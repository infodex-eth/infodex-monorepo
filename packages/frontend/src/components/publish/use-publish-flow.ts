// Preact-side phase-state machine for the publish flow (M13).
//
// Wraps the pure async `runPreflight` + `commitListing` from
// `@/lib/publish`. The status panel renders against the `phase` field;
// `submit()` walks through pre-flight → wallet popup → broadcasting →
// crediting → committed (or → error). M14 will tack on the upload
// phase after `committed`; nothing here commits to that shape yet.

import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { fallback, http, createPublicClient, type Address } from "viem";
import { type Chain } from "viem/chains";
import { rpcUrlsFor } from "@/lib/chain-config";
import { errMessage } from "@/lib/fmt";
import {
  commitListing,
  getBalance,
  runPreflight,
  runUploads,
  submitFundTransaction,
  type CommitListingOutput,
  type PreflightOutput,
  type PublishFormInputs,
} from "@/lib/publish";
import type { Burner } from "@/lib/burner";
import type { WalletClient, PublicClient } from "viem";
import type { PublishPhase } from "./status-panel";

interface UsePublishFlowDeps {
  readonly burner: Burner | null;
  readonly wallet: WalletClient | null;
  readonly walletAddr: Address | null;
  readonly walletChain: Chain;
  readonly publicClient: PublicClient;
  readonly chainId: number;
}

interface UsePublishFlow {
  phase: PublishPhase;
  submit: (form: PublishFormInputs) => Promise<void>;
  reset: () => void;
}

/** Polling cadence for the post-commit Turbo crediting wait. Sepolia's
 *  Payment Service requires ≥5 confirmations (~60–90 s) before the
 *  top-up tx is processed; once processed, the balance update lands
 *  within a few seconds. */
const CREDIT_POLL_INTERVAL_MS = 5_000;
/** Cadence at which the hook re-POSTs `submitFundTransaction({ txId })`
 *  to nudge Turbo's Payment Service. Idempotent — the server dedupes by
 *  tx id — so spamming this is harmless. M14 scope: "if the wait
 *  exceeds an upper bound (e.g., 5 min, configurable), the orchestrator
 *  re-POSTs submitFundTransaction({txId}) to nudge Turbo." The poll
 *  loop itself runs indefinitely (cancelled only by unmount / Reset);
 *  if the user navigates away, the banner picks up. */
const CREDIT_NUDGE_INTERVAL_MS = 5 * 60 * 1_000;
/** Hard ceiling on the crediting wait. On genuine underfunding the un-buffered
 *  cost is never reached; rather than spin forever, bail with a recoverable
 *  error so the row stays `committed` and the resume banner / "Finish upload"
 *  can pick it up. The 5-min nudge still fires inside this window. */
const CREDIT_MAX_WAIT_MS = 10 * 60 * 1_000;

export function usePublishFlow(deps: UsePublishFlowDeps): UsePublishFlow {
  const [phase, setPhase] = useState<PublishPhase>({ kind: "idle" });
  // Latch so a slow Turbo-credit poll that resolves AFTER the user
  // navigated away or hit Reset doesn't flip an unmounted gate back
  // to `committed`.
  const cancelRef = useRef(false);

  useEffect(() => {
    return () => {
      cancelRef.current = true;
    };
  }, []);

  const reset = useCallback(() => {
    cancelRef.current = false;
    setPhase({ kind: "idle" });
  }, []);

  const submit = useCallback(
    async (form: PublishFormInputs): Promise<void> => {
      const { burner, wallet, walletAddr, walletChain, publicClient, chainId } = deps;
      if (!burner || !wallet || !walletAddr) {
        setPhase({ kind: "error", message: "Connect a wallet and derive a burner first." });
        return;
      }

      cancelRef.current = false;
      try {
        setPhase({ kind: "preflighting" });
        const preflight: PreflightOutput = await runPreflight(form, {
          burner,
          walletAddr,
          chainId,
        });

        let out: CommitListingOutput | undefined;
        try {
          out = await commitListing(
            { preflight, stakedWei: preflight.formArgs.stakedWei, onPhase: (p) => setPhase(p) },
            { burner, walletClient: wallet, walletAddr, walletChain, publicClient, chainId }
          );
        } catch (e) {
          throw e;
        }

        if (cancelRef.current) return;

        // Crediting wait. Skip the poll loop entirely when the burner
        // already had enough credit (`turboTopUpWei === 0n`) — the
        // top-up tx was never sent.
        const target = preflight.topUp.expectedBalanceWinc;
        const committedPhase: PublishPhase = {
          kind: "committed",
          walletTxHash: out.walletTxHash,
          topUpTxHash: out.topUpTxHash,
          deployProxyTxHash: out.deployProxyTxHash,
          executeBatchTxHash: out.executeBatchTxHash,
        };
        if (preflight.turboTopUpWei !== 0n && target !== 0n) {
          setPhase({ kind: "crediting", expectedBalanceWinc: target });
          const startedAt = Date.now();
          let lastNudgeAt = startedAt;
          let credited = false;
          while (!cancelRef.current && !credited) {
            // Bounded wait: on genuine underfunding the bar is never reached.
            // Bail with a recoverable error (the row stays `committed`, so the
            // resume banner / "Finish upload" can retry) rather than hang.
            if (Date.now() - startedAt >= CREDIT_MAX_WAIT_MS) {
              throw new Error(
                "Turbo credit didn't arrive within 10 minutes. Your top-up may still be confirming — resume from the banner or /account once it lands.",
              );
            }
            await new Promise((r) => setTimeout(r, CREDIT_POLL_INTERVAL_MS));
            if (cancelRef.current) return;
            if (
              out.topUpTxHash &&
              Date.now() - lastNudgeAt >= CREDIT_NUDGE_INTERVAL_MS
            ) {
              lastNudgeAt = Date.now();
              try {
                await submitFundTransaction({
                  txId: out.topUpTxHash,
                  burnerPrivateKeyHex: burner.privateKeyHex,
                  chainId,
                });
              } catch {
                // Idempotent on the Payment Service; transient errors
                // get retried by the next nudge tick.
              }
            }
            try {
              const bal = await getBalance({
                burnerAddress: burner.address,
                burnerPrivateKeyHex: burner.privateKeyHex,
                chainId,
              });
              setPhase({
                kind: "crediting",
                expectedBalanceWinc: target,
                currentBalanceWinc: bal.winc,
              });
              // Exit on the UN-buffered cost: the credited balance arrives a
              // few winc short of the buffered `target` (lossy winc→wei→winc),
              // yet still covers the real cost. Comparing against the buffer
              // here is what hung uploads at "X/X+1 winc credited".
              if (bal.winc >= preflight.topUp.costWinc) credited = true;
            } catch {
              // Transient Payment-Service hiccup — keep polling.
              // Hard failures (signing / broadcast) belong to the error
              // surface; balance reads are best-effort.
            }
          }
        }

        if (cancelRef.current) return;
        setPhase(committedPhase);

        // Upload phase — M14. Stream the four signed data items in spec
        // order; deletes the IDB row on success. On failure the row stays
        // at `status="uploading"` and the banner picks it up.
        const uploadCommon = {
          walletTxHash: out.walletTxHash,
          topUpTxHash: out.topUpTxHash,
          deployProxyTxHash: out.deployProxyTxHash,
          executeBatchTxHash: out.executeBatchTxHash,
        };
        const uploadResult = await runUploads(
          { id: preflight.manifestId },
          {
            burner,
            chainId,
            onPhase: (p) => {
              if (cancelRef.current) return;
              if (p.kind === "uploading") {
                setPhase({ kind: "uploading", which: p.which, ...uploadCommon });
              }
            },
          },
        );

        if (cancelRef.current) return;
        setPhase({
          kind: "uploaded",
          manifestId: uploadResult.manifestId,
          ...uploadCommon,
        });
      } catch (err: any) {
        console.error(err);
        if (cancelRef.current) return;
        const message = errMessage(err);
        setPhase({ kind: "error", message });
      }
    },
    [deps.burner, deps.wallet, deps.walletAddr, deps.walletChain, deps.publicClient, deps.chainId]
  );

  return { phase, submit, reset };
}

/** Stateless viem public client for chains that don't expose one through
 *  the existing provider — only used as a fallback when callers don't
 *  pass `publicClient`. Routes through viem `fallback()` over the full
 *  `rpcUrlsFor` list (mirrors `viem-provider.tsx`'s `useViem`) so a down
 *  node 0 fails over instead of pinning the money path to one RPC. */
export function makeFallbackPublicClient(chainId: number): PublicClient {
  const urls = rpcUrlsFor(chainId);
  if (urls.length === 0)
    throw new Error(`usePublishFlow: no RPC URL configured for chain ${chainId}`);
  return createPublicClient({
    transport: fallback(urls.map((u) => http(u))),
  }) as unknown as PublicClient;
}
