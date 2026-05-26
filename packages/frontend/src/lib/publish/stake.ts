// Per-listing stake helpers (M13).
//
// Mirrors the wei-formula `FHEListingsGate.createListing` uses to
// compute `snapshotCourtCostWei + snapshotDeterrenceWei` so the publish
// page can suggest a stake that just clears SR3's under-staked
// sentinel:
//
//   courtCostWei  = BASE_COURT_COST_WEI + ((price * 3) / 100) * weiPerCent
//   deterrenceWei = ((price * 10) / 100) * weiPerCent
//   weiPerCent    = 1e24 / ETH_PRICE_IN_USD_8_DECIMALS
//
// Both contract and frontend use the same wei-pinned ETH/USD constant
// for v1 (no Chainlink read), so the suggestion lines up byte-for-byte
// with the on-chain threshold and the resulting listing lands in the
// default `getListings(0, …)` feed instead of the under-staked
// sentinel — see SR3 in `STAKE_REDESIGN_SPEC.md`.

/** Wei-flat base court cost. Matches `BASE_COURT_COST_WEI` in
 *  `FHEListingsGate.sol`. Small-tier; magnitude pinned by
 *  `game-theory.md` §"Court tiers". */
export const BASE_COURT_COST_WEI = 2_500_000_000_000_000n; // 0.0025 ether

/** Wei-pinned ETH/USD price used by the contract for stake-cost math.
 *  Matches `ETH_PRICE_IN_USD_8_DECIMALS` in `FHEListingsGate.sol`. */
export const ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000n; // $2000.00

/** Wei per USD cent at the pinned ETH/USD constant. */
export const WEI_PER_CENT = 10n ** 24n / ETH_PRICE_IN_USD_8_DECIMALS;

/** Per-listing stake threshold = `snapshotCourtCostWei + snapshotDeterrenceWei`.
 *  Listings staked below this land in the under-staked sentinel; at or above,
 *  in the default unsold feed. */
export function suggestedStakeWei(priceCentsUSD: bigint): bigint {
  if (priceCentsUSD < 0n) return BASE_COURT_COST_WEI;
  const courtCostWei = BASE_COURT_COST_WEI + ((priceCentsUSD * 3n) / 100n) * WEI_PER_CENT;
  const deterrenceWei = ((priceCentsUSD * 10n) / 100n) * WEI_PER_CENT;
  return courtCostWei + deterrenceWei;
}
