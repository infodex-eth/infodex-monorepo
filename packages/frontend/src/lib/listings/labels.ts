// Shared enum→label maps for a listing's on-chain category fields, so the
// listing card and the detail page render IDENTICAL badges instead of the card
// leaking raw enums (`Strategy: 0`, `Status: 0`). The maps + `?? String(n)`
// accessors mirror `escrowStatusLabel` (`@/lib/purchase/escrow.ts`); the fallback
// preserves the detail page's prior behaviour of showing the bare number for an
// unknown enum value.
//
// Values are verified against `FHEListingsGate` / `DoublyLinkedListingsLib`:
//   - `Status`           0 Active · 1 Sold · 2 Delisted
//   - `ReleaseStrategy`  0 Soft · 1 Safe · 2 Hard finality
//   - `NumCopiesCategory` 0 One · 1 N (limited) · 2 Infinite

export const LISTING_STATUS_LABEL: Record<number, string> = {
  0: "Active",
  1: "Sold",
  2: "Delisted",
};

export const RELEASE_STRATEGY_LABEL: Record<number, string> = {
  0: "Soft finality",
  1: "Safe finality",
  2: "Hard finality",
};

export const COPIES_LABEL: Record<number, string> = {
  0: "Single copy",
  1: "Limited copies",
  2: "Unlimited copies",
};

export function listingStatusLabel(status: number): string {
  return LISTING_STATUS_LABEL[status] ?? String(status);
}

export function releaseStrategyLabel(strategy: number): string {
  return RELEASE_STRATEGY_LABEL[strategy] ?? String(strategy);
}

export function copiesLabel(copies: number): string {
  return COPIES_LABEL[copies] ?? String(copies);
}

/** Availability line for the listing card + detail page. On-chain `numCopies`
 *  is a REMAINING count for One/N listings but a SOLD counter for Infinite
 *  ones (`FHEListingsGate.buyListing` increments it per sale), so rendering it
 *  as "available" showed 0-then-growing for unlimited listings. Branch on the
 *  category instead; `withSoldCount` appends the sold tally (detail page). */
export function availabilityLabel(
  copies: number,
  numCopies: bigint,
  opts?: { withSoldCount?: boolean }
): string {
  if (copies === 2) {
    return `unlimited available${opts?.withSoldCount ? ` — ${numCopies.toString()} sold` : ""}`;
  }
  return `${numCopies.toString()} ${numCopies === 1n ? "copy" : "copies"} available`;
}
