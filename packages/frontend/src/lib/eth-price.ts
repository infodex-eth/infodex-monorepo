// Live ETH/USD price read (M22.7.0).
//
// `FHEListingsGate` keeps its own `ethPriceUsd8Dec` (8-decimal USD, e.g.
// `2000_00000000` for $2000) and uses it for ALL stake-cost + buy-price wei
// math: `weiPerCent = 1e24 / ethPriceUsd8Dec`. It is admin-settable in the
// bounded range $100–$1,000,000 (`setEthPriceUsd`), so the old hardcoded $2000
// frontend constant could diverge ~500× — over-pricing a stake suggestion or,
// worse, UNDER-funding a buy so `buyListing` reverts `InsufficientFunds` (the
// contract recomputes `costWei` from the live price the UI didn't read).
//
// This is the contract's OWN price storage — NOT the header's Chainlink ETH/USD
// strip (`root-layout.tsx`), which is display-only and a different feed. The
// pure wei math lives in `lib/publish/stake.ts` (`weiPerCentFrom`); this module
// only owns the on-chain read and the Preact hook that hoists it into callers.

import { useEffect, useState } from "preact/hooks";
import type { PublicClient } from "viem";

import { FHEListingsGate } from "@/contracts";
import { weiPerCentFrom } from "@/lib/publish/stake";
import { useChain } from "@/components/providers/chain-provider";
import { useViem } from "@/components/providers/viem-provider";

/** Read the live `ethPriceUsd8Dec` and derive `weiPerCent`. Async (the pure
 *  helpers cannot read chain) — same `publicClient.readContract` pattern as
 *  `lib/purchase/escrow.ts` / `purchases.ts`. Reverts if the gate has no code
 *  on this chain (mainnet has no deploy); callers treat that as "price
 *  unknown" and gate their write UI accordingly. */
export async function readWeiPerCent(publicClient: PublicClient): Promise<bigint> {
  const ethPriceUsd8Dec = await publicClient.readContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "ethPriceUsd8Dec",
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
   *  (e.g. a chain with no gate deploy). Consumers must NOT fall back to a
   *  hardcoded price — a wrong `weiPerCent` mis-prices the buy. */
  readonly weiPerCent: bigint | null;
  readonly loading: boolean;
  readonly error: string | null;
}

/** Read `FHEListingsGate.ethPriceUsd8Dec()` once per chain and expose the
 *  derived `weiPerCent`. Shared by the buy flow (`use-purchase-flow.ts`), the
 *  publish page, and the relist modal so the suggested stake + buy quote all
 *  track the SAME live price the contract will charge. Re-reads on chain
 *  switch. The price only changes via the admin `setEthPriceUsd` (rare), so a
 *  one-shot read — not a block watch — is sufficient. */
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
            error:
              (err as { shortMessage?: string; message?: string })?.shortMessage ??
              (err as { message?: string })?.message ??
              String(err),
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
