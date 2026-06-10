// Buyer purchase orchestrator (B1). A Preact hook that drives the
// buy → (finality-gated) access → receive → settle state machine on the
// listing-detail page. Mirrors the publish side's pattern (a hook over the
// provider-agnostic `lib/purchase/{buy,access,escrow}.ts` functions); follows
// `lib/burner/use-burner.ts` precedent for a lib hook that consumes providers.
//
// The buyer is wallet-direct: no burner, one popup to buy, a second only for
// Safe/Hard finality (`allowBuyerToAccess`), one signature to decrypt, one popup
// to approve delivery.

import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { PublicClient, ReadContractReturnType } from "viem";

import { FHEListingsGate } from "@/contracts";
import { featuresFor } from "@/lib/chain-config";
import { recoverPrivateFile } from "@/lib/publish";
import type { FheSignTypedDataFn, RecoverPrivatePhase } from "@/lib/publish";
import { useChain } from "@/components/providers/chain-provider";
import { useViem } from "@/components/providers/viem-provider";
import { useWallet } from "@/components/providers/viem-wallet-provider";

import { buyListing } from "./buy";
import type { PurchaseWriteDeps } from "./buy";
import {
  allowBuyerToAccess,
  blocksUntilAccess,
  canRequestAccess,
  isImmediateAccess,
} from "./access";
import { approveDelivery, ESCROW_STATUS, findMyPurchase, readEscrow } from "./escrow";

type ListingData = ReadContractReturnType<typeof FHEListingsGate.abi, "getListing">;

/** Every distinct UI state of the buyer journey. */
export type BuyerPhase =
  | { kind: "idle" }
  | { kind: "buying" }
  | {
      kind: "awaitingFinality";
      escrowId: bigint;
      purchaseBlock: bigint;
      currentBlock: bigint;
      strategy: number;
    }
  | { kind: "readyToGrant"; escrowId: bigint; purchaseBlock: bigint; strategy: number }
  | { kind: "granting"; escrowId: bigint; purchaseBlock: bigint; strategy: number }
  | { kind: "readyToReceive"; escrowId: bigint }
  | { kind: "receiving"; escrowId: bigint; sub: RecoverPrivatePhase | null }
  | { kind: "received"; escrowId: bigint; content: Uint8Array }
  | { kind: "settling"; escrowId: bigint; content: Uint8Array; rating: number }
  | { kind: "settled"; escrowId: bigint; content: Uint8Array | null; rating: number | null }
  // Dispute / dispute-ended statuses live in B2/B3 — surface neutrally, no Buy.
  | { kind: "activeEscrow"; escrowId: bigint; status: number }
  | { kind: "error"; message: string; recover: BuyerPhase };

export interface UsePurchaseFlowArgs {
  readonly listing: ListingData;
  readonly listingIdx: bigint;
}

export interface UsePurchaseFlow {
  readonly phase: BuyerPhase;
  /** Connected + on a chain that can buy (Sepolia). */
  readonly ready: boolean;
  /** Why buying is unavailable, or null when `ready`. */
  readonly notReadyReason: string | null;
  /** Cold-reload purchase restore in flight. */
  readonly restoring: boolean;
  /** Blocks left in the Safe/Hard finality wait, or null outside that phase. */
  readonly blocksRemaining: bigint | null;
  buy(): Promise<void>;
  grantAccess(): Promise<void>;
  receive(): Promise<void>;
  approve(rating: number): Promise<void>;
  retry(): void;
}

function errMessage(err: unknown): string {
  return (
    (err as { shortMessage?: string; message?: string })?.shortMessage ||
    (err as { message?: string })?.message ||
    String(err)
  );
}

/** `allowBuyerToAccess` reverts `AlreadyReleased` when the ACL is already
 *  granted (e.g. after a reload where we couldn't tell). Treat that as a
 *  success-advance, not an error. */
function isAlreadyReleased(err: unknown): boolean {
  return /AlreadyReleased/i.test(errMessage(err));
}

/** Map a buy/receive/settle failure to buyer-facing copy. Extends the publish
 *  side's `friendlyRecoverError` with the buyer-path custom errors. */
function friendlyBuyerError(err: unknown): string {
  const msg = errMessage(err);
  if (/user rejected|user denied|rejected the request|\b4001\b/i.test(msg)) {
    return "Transaction declined in your wallet.";
  }
  if (/SenderAlreadyBoughtIt/i.test(msg)) {
    return "You've already bought this listing — reload the page to access it.";
  }
  if (/FinalityNotSatisfied/i.test(msg)) {
    return "Access isn't unlocked yet — wait for the finality window to pass.";
  }
  if (/InsufficientFunds/i.test(msg)) {
    return "Your wallet doesn't have enough ETH to cover the price.";
  }
  if (/ListingIsSoldOut/i.test(msg)) {
    return "This listing just sold out.";
  }
  if (/operation-specific|integrity|gcm|tag|too short/i.test(msg)) {
    return "The downloaded file failed its integrity check — try receiving again.";
  }
  if (/gateway|fetch|http|network|aborted/i.test(msg)) {
    return "Couldn't reach the Arweave gateway — try again.";
  }
  return msg;
}

export function usePurchaseFlow({ listing, listingIdx }: UsePurchaseFlowArgs): UsePurchaseFlow {
  const client = useViem();
  const { wallet, address } = useWallet();
  const { chain } = useChain();
  const features = featuresFor(chain.id);

  const [phase, setPhase] = useState<BuyerPhase>({ kind: "idle" });
  const [restoring, setRestoring] = useState(false);

  // Latest phase for callbacks/async without re-binding them on every change.
  const phaseRef = useRef<BuyerPhase>(phase);
  phaseRef.current = phase;

  const getDeps = useCallback((): PurchaseWriteDeps | null => {
    if (!wallet || !address) return null;
    return {
      walletClient: wallet,
      walletAddr: address,
      walletChain: chain,
      publicClient: client as unknown as PublicClient,
      chainId: chain.id,
    };
  }, [wallet, address, chain, client]);

  const strategy = Number(listing.releaseStrategy);

  // Latest deps for the restore effect without depending on `getDeps`'s
  // identity: the provider contexts may hand out fresh (but equivalent) object
  // references on unrelated re-renders (e.g. the header's per-block ticks), and
  // a re-run of the effect synchronously resets the phase — which would clobber
  // a just-completed buy back to "idle" while the RPC's log index still lags
  // its state reads (live-run-discovered: the buyer of the last copy saw
  // "no longer available" instead of their purchase).
  const getDepsRef = useRef(getDeps);
  getDepsRef.current = getDeps;

  // Cold-reload restore. Resets to idle whenever the (wallet, listing, chain)
  // identity REALLY changes — primitive deps only, see `getDepsRef` above —
  // then, on a buy-capable chain, looks up a prior CopyPurchased and rehydrates
  // the phase from the live escrow status. The `phaseRef.current.kind ===
  // "idle"` guards prevent clobbering an in-session action that started while
  // the async lookup was in flight.
  useEffect(() => {
    let cancelled = false;
    setPhase({ kind: "idle" });
    const deps = getDepsRef.current();
    if (!address || !features.fheWritesEnabled || !deps) return;
    (async () => {
      setRestoring(true);
      try {
        const found = await findMyPurchase({ listingIdx, walletAddr: address }, deps);
        if (cancelled || !found || phaseRef.current.kind !== "idle") return;
        const escrow = await readEscrow(found.escrowId, deps);
        if (cancelled || phaseRef.current.kind !== "idle") return;
        const status = Number(escrow.status);
        if (status === ESCROW_STATUS.Reviewed || status === ESCROW_STATUS.ChallengePeriodEnded) {
          setPhase({ kind: "settled", escrowId: found.escrowId, content: null, rating: null });
        } else if (status === ESCROW_STATUS.AwaitingBuyerDecision) {
          if (isImmediateAccess(strategy)) {
            setPhase({ kind: "readyToReceive", escrowId: found.escrowId });
          } else {
            const currentBlock = await deps.publicClient.getBlockNumber();
            if (cancelled || phaseRef.current.kind !== "idle") return;
            setPhase(
              canRequestAccess(currentBlock, found.purchaseBlock, strategy)
                ? {
                    kind: "readyToGrant",
                    escrowId: found.escrowId,
                    purchaseBlock: found.purchaseBlock,
                    strategy,
                  }
                : {
                    kind: "awaitingFinality",
                    escrowId: found.escrowId,
                    purchaseBlock: found.purchaseBlock,
                    currentBlock,
                    strategy,
                  }
            );
          }
        } else {
          setPhase({ kind: "activeEscrow", escrowId: found.escrowId, status });
        }
      } catch (err) {
        // Restore is best-effort — a getLogs failure just leaves the Buy CTA.
        console.warn("purchase restore failed:", err);
      } finally {
        if (!cancelled) setRestoring(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chain.id, address, features.fheWritesEnabled, listingIdx, strategy]);

  // Finality block-watch — mounted only while waiting. Re-checks `p.kind` inside
  // the updater so it never clobbers a phase the user advanced between ticks.
  useEffect(() => {
    if (phase.kind !== "awaitingFinality") return;
    const unwatch = client.watchBlockNumber({
      emitOnBegin: true,
      pollingInterval: 5_000,
      onBlockNumber: (bn) => {
        setPhase((p) => {
          if (p.kind !== "awaitingFinality") return p;
          if (canRequestAccess(bn, p.purchaseBlock, p.strategy)) {
            return {
              kind: "readyToGrant",
              escrowId: p.escrowId,
              purchaseBlock: p.purchaseBlock,
              strategy: p.strategy,
            };
          }
          return { ...p, currentBlock: bn };
        });
      },
    });
    return unwatch;
  }, [phase.kind, client]);

  const buy = useCallback(async () => {
    const deps = getDeps();
    if (!deps) {
      setPhase({ kind: "error", message: "Connect a wallet to buy.", recover: { kind: "idle" } });
      return;
    }
    setPhase({ kind: "buying" });
    try {
      const { escrowId, purchaseBlock } = await buyListing(
        { listingIdx, priceCentsUSD: listing.priceCentsUSD },
        deps
      );
      if (isImmediateAccess(strategy)) {
        setPhase({ kind: "readyToReceive", escrowId });
        return;
      }
      const currentBlock = await deps.publicClient.getBlockNumber();
      setPhase(
        canRequestAccess(currentBlock, purchaseBlock, strategy)
          ? { kind: "readyToGrant", escrowId, purchaseBlock, strategy }
          : { kind: "awaitingFinality", escrowId, purchaseBlock, currentBlock, strategy }
      );
    } catch (err) {
      setPhase({ kind: "error", message: friendlyBuyerError(err), recover: { kind: "idle" } });
    }
  }, [getDeps, listingIdx, listing.priceCentsUSD, strategy]);

  const grantAccess = useCallback(async () => {
    const cur = phaseRef.current;
    if (cur.kind !== "readyToGrant") return;
    const back = cur;
    const deps = getDeps();
    if (!deps) {
      setPhase({ kind: "error", message: "Connect a wallet.", recover: back });
      return;
    }
    setPhase({
      kind: "granting",
      escrowId: cur.escrowId,
      purchaseBlock: cur.purchaseBlock,
      strategy: cur.strategy,
    });
    try {
      await allowBuyerToAccess({ listingIdx }, deps);
      setPhase({ kind: "readyToReceive", escrowId: cur.escrowId });
    } catch (err) {
      if (isAlreadyReleased(err)) {
        setPhase({ kind: "readyToReceive", escrowId: cur.escrowId });
        return;
      }
      setPhase({ kind: "error", message: friendlyBuyerError(err), recover: back });
    }
  }, [getDeps, listingIdx]);

  const receive = useCallback(async () => {
    const cur = phaseRef.current;
    if (cur.kind !== "readyToReceive" && cur.kind !== "settled") return;
    const { escrowId } = cur;
    const wasSettled = cur.kind === "settled";
    const settledRating = cur.kind === "settled" ? cur.rating : null;
    const deps = getDeps();
    if (!deps) {
      setPhase({ kind: "error", message: "Connect a wallet.", recover: cur });
      return;
    }
    const signTypedData = deps.walletClient.signTypedData.bind(
      deps.walletClient
    ) as unknown as FheSignTypedDataFn;
    setPhase({ kind: "receiving", escrowId, sub: null });
    try {
      const content = await recoverPrivateFile({
        keyCt: listing.keyCt,
        manifestId: listing.manifestId,
        walletAddr: deps.walletAddr,
        signTypedData,
        chainId: deps.chainId,
        onPhase: (sub) => setPhase((p) => (p.kind === "receiving" ? { ...p, sub } : p)),
      });
      setPhase(
        wasSettled
          ? { kind: "settled", escrowId, content, rating: settledRating }
          : { kind: "received", escrowId, content }
      );
    } catch (err) {
      setPhase({ kind: "error", message: friendlyBuyerError(err), recover: cur });
    }
  }, [getDeps, listing.keyCt, listing.manifestId]);

  const approve = useCallback(
    async (rating: number) => {
      const cur = phaseRef.current;
      if (cur.kind !== "received") return;
      const back = cur;
      const deps = getDeps();
      if (!deps) {
        setPhase({ kind: "error", message: "Connect a wallet.", recover: back });
        return;
      }
      setPhase({ kind: "settling", escrowId: cur.escrowId, content: cur.content, rating });
      try {
        await approveDelivery({ escrowId: cur.escrowId, rating }, deps);
        setPhase({ kind: "settled", escrowId: cur.escrowId, content: cur.content, rating });
      } catch (err) {
        setPhase({ kind: "error", message: friendlyBuyerError(err), recover: back });
      }
    },
    [getDeps]
  );

  const retry = useCallback(() => {
    setPhase((p) => (p.kind === "error" ? p.recover : p));
  }, []);

  const isConnected = address !== null && wallet !== null;
  const ready = isConnected && features.fheWritesEnabled;
  const notReadyReason = !isConnected
    ? "Connect a wallet to buy."
    : !features.fheWritesEnabled
      ? `Buying needs Sepolia's FHE relayer — it's unavailable on ${features.label}. Switch to Sepolia (Testnet).`
      : null;

  const blocksRemaining =
    phase.kind === "awaitingFinality"
      ? blocksUntilAccess(phase.currentBlock, phase.purchaseBlock, phase.strategy)
      : null;

  return {
    phase,
    ready,
    notReadyReason,
    restoring,
    blocksRemaining,
    buy,
    grantAccess,
    receive,
    approve,
    retry,
  };
}
