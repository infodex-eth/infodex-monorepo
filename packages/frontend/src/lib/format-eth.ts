// Shared compact ETH formatting (M22.7.3 D1).
//
// Lifted verbatim from the three formerly-inline copies in `listing-card.tsx`,
// `listings/buy-panel.tsx`, and `pages/listing-detail.tsx` so the new
// balances/funding surface and those three pages share one definition. The
// rendered string is byte-identical to the old inline copies (same trailing-
// zero trim rule + `" ETH"` suffix) — the three pre-existing surfaces are
// unchanged.

import { formatEther } from "viem";

/** Trim trailing zeros from a `formatEther` result for compact display. */
export function trimEth(eth: string): string {
  if (!eth.includes(".")) return eth;
  let out = eth.replace(/0+$/, "");
  if (out.endsWith(".")) out += "0";
  return out;
}

/** Compact `<wei> ETH` label. */
export function fmtEth(wei: bigint): string {
  return `${trimEth(formatEther(wei))} ETH`;
}
