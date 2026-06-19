import { describe, expect, it } from "vitest";

import { hasClaimable } from "./withdraw";

// M23.6: only the pure `hasClaimable` predicate is unit-tested — the
// `readPendingBalance` read + `withdrawFromEscrow` write are impure +
// Sepolia-only (manual-e2e, like `buyListing` / `approveDelivery`).
describe("hasClaimable", () => {
  it("is false while the balance is unread (null)", () => {
    expect(hasClaimable(null)).toBe(false);
  });

  it("is false for a zero balance — the zero-state, no withdraw offered", () => {
    expect(hasClaimable(0n)).toBe(false);
  });

  it("is true for any positive balance", () => {
    expect(hasClaimable(1n)).toBe(true);
    expect(hasClaimable(10n ** 18n)).toBe(true);
  });
});
