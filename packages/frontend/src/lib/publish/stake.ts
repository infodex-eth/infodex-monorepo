// Per-listing stake helpers (M13).
//
// Mirrors the wei-formula `FHEListingsGate.createListing` uses to compute
// `snapshotCourtCostWei + snapshotDeterrenceWei` — SR3's under-staked cutoff
// (`STAKE_REDESIGN_SPEC.md`):
//
//   courtCostWei  = BASE_COURT_COST_WEI + (price * 3 * weiPerCent) / 100
//   deterrenceWei = (price * 10 * weiPerCent) / 100
//   weiPerCent    = 1e24 / ethPriceUsd8Dec
//
// Ordering is load-bearing: the contract scales by `weiPerCent` BEFORE the
// /100 (M26.1 Finding 5 — so cheap listings' percentage terms don't truncate
// to zero). `stakeThresholdWei` reproduces that byte-for-byte. An earlier
// version of this helper divided first, flooring away up to 99·weiPerCent per
// term — enough to route a "Use suggested" listing into the under-staked
// sentinel at an UNCHANGED price whenever `price*3 % 100` / `price*10 % 100`
// carried a remainder (e.g. $4.99).
//
// M22.7.0 / M25.0: `weiPerCent` is the gate's live Chainlink read
// (`weiPerCentFrom(currentEthPriceUsd8Dec())`, see `lib/eth-price.ts`),
// threaded in as a parameter so these helpers stay pure; never hardcode a
// price.
//
// `suggestedStakeWei` deliberately does NOT target the threshold exactly: the
// contract re-reads Chainlink when `createListing` mines — minutes after the
// quote (FHE relayer round-trip, Arweave uploads, wallet think-time, receipt
// waits) — so an exact-threshold stake flips under-staked on any adverse
// price move. The suggestion adds headroom and rounds up; stake is refundable
// and counts toward displayed trust, so overshoot costs nothing.

/** Wei-flat base court cost. Matches `BASE_COURT_COST_WEI` in
 *  `FHEListingsGate.sol`. Small-tier; magnitude pinned by
 *  `game-theory.md` §"Court tiers". */
export const BASE_COURT_COST_WEI = 2_500_000_000_000_000n; // 0.0025 ether

/** Wei per USD cent at a given ETH/USD price (8-decimal, the
 *  `FHEListingsGate.currentEthPriceUsd8Dec()` shape). Mirrors the contract's
 *  `weiPerCent = 1e24 / ethPriceUsd8Dec` exactly. Read the live price via
 *  `lib/eth-price.ts` and pass the result here; never hardcode a price. */
export function weiPerCentFrom(ethPriceUsd8Dec: bigint): bigint {
  return 10n ** 24n / ethPriceUsd8Dec;
}

/** Per-listing stake threshold = `snapshotCourtCostWei + snapshotDeterrenceWei`,
 *  byte-for-byte the contract's `createListing` math at the given price.
 *  Listings staked below this land in the under-staked sentinel; at or above,
 *  in the default unsold feed. Compare hand-typed stakes against THIS (not the
 *  buffered suggestion) so an exact-threshold stake isn't flagged. */
export function stakeThresholdWei(priceCentsUSD: bigint, weiPerCent: bigint): bigint {
  if (priceCentsUSD < 0n) return BASE_COURT_COST_WEI;
  const courtCostWei = BASE_COURT_COST_WEI + (priceCentsUSD * 3n * weiPerCent) / 100n;
  const deterrenceWei = (priceCentsUSD * 10n * weiPerCent) / 100n;
  return courtCostWei + deterrenceWei;
}

/** Drift headroom the suggestion adds on top of the exact threshold. Chainlink
 *  ETH/USD moves in ~0.5%-deviation ticks and a publish spans minutes between
 *  the quote and the mine-time snapshot, so 5% covers several adverse ticks. */
export const SUGGESTED_STAKE_HEADROOM_PERCENT = 5n;

/** Suggestions round UP to this granularity so the stake input gets a tidy
 *  6-decimal ETH string (rounding up preserves ≥ threshold). */
const SUGGESTION_ROUNDING_WEI = 10n ** 12n;

/** The "Use suggested" amount: `stakeThresholdWei` plus
 *  `SUGGESTED_STAKE_HEADROOM_PERCENT` (ceil), rounded up to a 6-dp ETH value. */
export function suggestedStakeWei(priceCentsUSD: bigint, weiPerCent: bigint): bigint {
  const threshold = stakeThresholdWei(priceCentsUSD, weiPerCent);
  const buffered = threshold + (threshold * SUGGESTED_STAKE_HEADROOM_PERCENT + 99n) / 100n;
  return (
    ((buffered + SUGGESTION_ROUNDING_WEI - 1n) / SUGGESTION_ROUNDING_WEI) * SUGGESTION_ROUNDING_WEI
  );
}
