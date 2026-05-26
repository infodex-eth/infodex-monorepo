// Preact-side phase-state machine for the publish flow (M13).
//
// Wraps the pure async `runPreflight` + `commitListing` from
// `@/lib/publish`. The status panel renders against the `phase` field;
// `submit()` walks through pre-flight → wallet popup → broadcasting →
// crediting → committed (or → error). M14 will tack on the upload
// phase after `committed`; nothing here commits to that shape yet.

import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { http, createPublicClient, type Address } from "viem";
import { type Chain } from "viem/chains";
import { rpcUrlsFor } from "@/lib/chain-config";
import {
  commitListing,
  getBalance,
  runPreflight,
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
/** Hard cap so a Payment-Service stall doesn't leave the user staring
 *  at a spinner forever. After the cap, the panel keeps showing
 *  `crediting` but the polling stops — the M14 pending-uploads banner
 *  will resume on next visit. */
const CREDIT_POLL_TIMEOUT_MS = 5 * 60 * 1_000;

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
        if (preflight.turboTopUpWei === 0n || target === 0n) {
          setPhase({
            kind: "committed",
            walletTxHash: out.walletTxHash,
            topUpTxHash: out.topUpTxHash,
            deployProxyTxHash: out.deployProxyTxHash,
            executeBatchTxHash: out.executeBatchTxHash,
          });
          return;
        }

        setPhase({ kind: "crediting", expectedBalanceWinc: target });
        const deadline = Date.now() + CREDIT_POLL_TIMEOUT_MS;
        while (!cancelRef.current && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, CREDIT_POLL_INTERVAL_MS));
          if (cancelRef.current) return;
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
            if (bal.winc >= target) break;
          } catch {
            // Transient Payment-Service hiccup — keep polling until the
            // deadline. The error-state surface is reserved for hard
            // failures (signing / broadcast) that the user must react to.
          }
        }

        if (cancelRef.current) return;
        setPhase({
          kind: "committed",
          walletTxHash: out.walletTxHash,
          topUpTxHash: out.topUpTxHash,
          deployProxyTxHash: out.deployProxyTxHash,
          executeBatchTxHash: out.executeBatchTxHash,
        });
      } catch (err: any) {
        console.error(err);
        if (cancelRef.current) return;
        const message = err?.shortMessage || err?.message || String(err);
        setPhase({ kind: "error", message });
      }
    },
    [deps.burner, deps.wallet, deps.walletAddr, deps.walletChain, deps.publicClient, deps.chainId]
  );

  return { phase, submit, reset };
}

/** Stateless viem public client for chains that don't expose one through
 *  the existing provider — only used as a fallback when callers don't
 *  pass `publicClient`. */
export function makeFallbackPublicClient(chainId: number): PublicClient {
  const rpcUrl = rpcUrlsFor(chainId)[0];
  if (!rpcUrl) throw new Error(`usePublishFlow: no RPC URL configured for chain ${chainId}`);
  return createPublicClient({ transport: http(rpcUrl) }) as unknown as PublicClient;
}
