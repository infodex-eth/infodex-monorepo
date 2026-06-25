// Shared formatting + error-extraction helpers (M23.4).
//
// The home for cross-surface display helpers. `fmtEth`/`trimEth` moved here from
// the former `format-eth.ts` (M22.7.3); the leftover re-export shim was deleted in
// M24.1, so all importers now point at `@/lib/fmt` directly. `formatPriceUSD` and
// `errMessage` were de-duplicated from their former inline copies across the
// publish/purchase/listing surfaces.

import { formatEther } from "viem";

/** Trim trailing zeros from a `formatEther` result for compact display. */
export function trimEth(eth: string, precision: number = 10): string {
  if (!eth.includes(".")) return eth;
  let out = eth.replace(/0+$/, "");
  if (out.endsWith(".")) out += "0";
  return out.substring(0, out.indexOf(".") + precision);
}

/** Compact `<wei> ETH` label. */
export function fmtEth(wei: bigint, precision: number = 10): string {
  return `${trimEth(formatEther(wei), precision)} ETH`;
}

/** USD-cent price → display string. `0` renders as "Free". Listings are priced
 *  in USD cents (`priceCentsUSD`), not an ETH snapshot. Lifted from the former
 *  local copy in `pages/listing-detail.tsx`. */
export function formatPriceUSD(priceCentsUSD: bigint): string {
  if (priceCentsUSD === 0n) return "Free";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(Number(priceCentsUSD) / 100);
}

/** Extract a human-facing message from an unknown thrown value: prefer viem's
 *  `shortMessage`, then a plain `message`, then `String(err)`. `||` (not `??`)
 *  is deliberate — an empty `shortMessage`/`message` falls through to the next.
 *  Consolidates the copies that were inlined across the flows. */
export function errMessage(err: unknown): string {
  return (
    (err as { shortMessage?: string; message?: string })?.shortMessage ||
    (err as { message?: string })?.message ||
    String(err)
  );
}
