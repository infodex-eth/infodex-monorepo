// Live ETH/USD price read (M22.7.0; M25.0 Chainlink oracle).
//
// `FHEListingsGate.currentEthPriceUsd8Dec()` returns the live ETH/USD price
// (8-decimal USD, e.g. `2000_00000000` for $2000) the contract uses for ALL
// stake-cost + buy-price wei math: `weiPerCent = 1e24 / ethPriceUsd8Dec`.
// M25.0 made this a Chainlink `AggregatorV3` read (was an admin-set scalar), so
// the getter REVERTS on a stale / out-of-band / invalid feed — callers surface
// that as "price unknown" and gate their write UI off (better than mis-pricing
// a buy into `buyListing`'s `InsufficientFunds`: the contract recomputes
// `costWei` from the same live read the UI didn't read).
//
// This is the gate's OWN settlement read (band- + staleness-checked on-chain) —
// distinct from the header's display-only direct Chainlink read in
// `root-layout.tsx` (`featuresFor().ethUsdFeedAddress`). Use THIS for anything
// that must equal settlement; the header strip is cosmetic. The pure wei math
// lives in `lib/publish/stake.ts` (`weiPerCentFrom`); this module only owns the
// on-chain read and the Preact hook that hoists it into callers.

import { useEffect, useState } from "preact/hooks";
import type { PublicClient } from "viem";

import { FHEListingsGate } from "@/contracts";
import { weiPerCentFrom } from "@/lib/publish/stake";
import { errMessage } from "@/lib/fmt";
import { useChain } from "@/components/providers/chain-provider";
import { useViem } from "@/components/providers/viem-provider";

/** Read the live `currentEthPriceUsd8Dec()` and derive `weiPerCent`. Async (the
 *  pure helpers cannot read chain) — same `publicClient.readContract` pattern as
 *  `lib/purchase/escrow.ts` / `purchases.ts`. Reverts if the gate has no code on
 *  this chain (mainnet has no deploy) OR (M25.0) if the Chainlink feed is stale /
 *  out-of-band / invalid; callers treat either as "price unknown" and gate their
 *  write UI accordingly. Exported for click-time re-quotes: the publish page's
 *  "Use suggested" re-reads here so the stake suggestion doesn't ride the
 *  mount-time price of `useWeiPerCent` (which can be arbitrarily stale by the
 *  time the user clicks). */
export async function readWeiPerCent(publicClient: PublicClient): Promise<bigint> {
  const ethPriceUsd8Dec = await publicClient.readContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "currentEthPriceUsd8Dec",
  });
  return weiPerCentFrom(ethPriceUsd8Dec as bigint);
}

/** Approximate USD label for a wei amount at the contract's live price.
 *  `weiPerCent` is wei-per-cent (`useWeiPerCent()` / `readWeiPerCent()`), so
 *  `wei / weiPerCent` is whole cents — sub-cent precision is truncated, this is
 *  a display-only approximation. Returns `null` when the price is unknown
 *  (`weiPerCent` null/0) so callers can simply omit the USD line. The price MUST
 *  come from the on-chain gate, never the Chainlink header feed
 *  (`featuresFor().ethUsdFeedAddress`). */
export function fmtUsdFromWei(wei: bigint, weiPerCent: bigint | null): string | null {
  if (weiPerCent === null || weiPerCent <= 0n) return null;
  const cents = wei / weiPerCent;
  return `$${(Number(cents) / 100).toFixed(2)}`;
}

export interface WeiPerCentState {
  /** Live `1e24 / ethPriceUsd8Dec`, or `null` while loading / on read failure
   *  (no gate deploy on this chain, or — M25.0 — a stale / out-of-band Chainlink
   *  feed). Consumers must NOT fall back to a hardcoded price — a wrong
   *  `weiPerCent` mis-prices the buy. */
  readonly weiPerCent: bigint | null;
  readonly loading: boolean;
  readonly error: string | null;
}

/** Read `FHEListingsGate.currentEthPriceUsd8Dec()` once per chain and expose the
 *  derived `weiPerCent`. Shared by the buy flow (`use-purchase-flow.ts`), the
 *  publish page, and the relist modal so the suggested stake + buy quote all
 *  track the SAME live price the contract will charge. Re-reads on chain switch.
 *  A one-shot read (not a block watch) — M25.0's Chainlink feed drifts slowly,
 *  and a buy/publish re-reads it on-chain at write time anyway. */
export function useWeiPerCent(): WeiPerCentState {
  const publicClient = useViem();
  const { chain } = useChain();
  const [state, setState] = useState<WeiPerCentState>({
    weiPerCent: null,
    loading: true,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    setState({ weiPerCent: null, loading: true, error: null });
    (async () => {
      try {
        const weiPerCent = await readWeiPerCent(publicClient as unknown as PublicClient);
        if (!cancelled) setState({ weiPerCent, loading: false, error: null });
      } catch (err) {
        if (!cancelled) {
          setState({
            weiPerCent: null,
            loading: false,
            error: errMessage(err),
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [publicClient, chain.id]);

  return state;
}
