// Per-listing stake helpers (M13).
//
// Mirrors the wei-formula `FHEListingsGate.createListing` uses to
// compute `snapshotCourtCostWei + snapshotDeterrenceWei` so the publish
// page can suggest a stake that just clears SR3's under-staked
// sentinel:
//
//   courtCostWei  = BASE_COURT_COST_WEI + ((price * 3) / 100) * weiPerCent
//   deterrenceWei = ((price * 10) / 100) * weiPerCent
//   weiPerCent    = 1e24 / ethPriceUsd8Dec
//
// M22.7.0 / M25.0: `weiPerCent` is no longer a wei-pinned $2000 constant. The
// gate's price is a live Chainlink ETH/USD read (M25.0 replaced the admin
// scalar), bounded $100–$1,000,000, so a hardcoded $2000 could diverge ~500×
// and mis-price a buy into `InsufficientFunds`. The live value is read on-chain
// (`weiPerCentFrom(currentEthPriceUsd8Dec())`, see `lib/eth-price.ts`) and
// threaded in as a parameter — these helpers stay pure so the suggestion still
// lines up byte-for-byte with the on-chain threshold and the listing lands in
// the default `getListings(0, …)` feed instead of the under-staked sentinel
// (SR3 in `STAKE_REDESIGN_SPEC.md`).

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

/** Per-listing stake threshold = `snapshotCourtCostWei + snapshotDeterrenceWei`.
 *  Listings staked below this land in the under-staked sentinel; at or above,
 *  in the default unsold feed. `weiPerCent` is the live on-chain price (via
 *  `weiPerCentFrom(currentEthPriceUsd8Dec())`). */
export function suggestedStakeWei(priceCentsUSD: bigint, weiPerCent: bigint): bigint {
  if (priceCentsUSD < 0n) return BASE_COURT_COST_WEI;
  const courtCostWei = BASE_COURT_COST_WEI + ((priceCentsUSD * 3n) / 100n) * weiPerCent;
  const deterrenceWei = ((priceCentsUSD * 10n) / 100n) * weiPerCent;
  return courtCostWei + deterrenceWei;
}
