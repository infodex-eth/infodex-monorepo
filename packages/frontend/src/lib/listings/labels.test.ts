// Tests for the shared listing label accessors. The card + detail page both
// render these, so the accessors must (1) map every known enum value to the
// exact human label and (2) fall back to the bare number for an unknown value,
// preserving the detail page's prior `?? listing.status` behaviour.

import { describe, expect, it } from "vitest";
import {
  availabilityLabel,
  copiesLabel,
  listingStatusLabel,
  releaseStrategyLabel,
} from "./labels";

describe("listingStatusLabel", () => {
  it("maps known status enum values", () => {
    expect(listingStatusLabel(0)).toBe("Active");
    expect(listingStatusLabel(1)).toBe("Sold");
    expect(listingStatusLabel(2)).toBe("Delisted");
  });

  it("falls back to the bare number for an unknown value", () => {
    expect(listingStatusLabel(9)).toBe("9");
  });
});

describe("releaseStrategyLabel", () => {
  it("maps known release-strategy enum values", () => {
    expect(releaseStrategyLabel(0)).toBe("Soft finality");
    expect(releaseStrategyLabel(1)).toBe("Safe finality");
    expect(releaseStrategyLabel(2)).toBe("Hard finality");
  });

  it("falls back to the bare number for an unknown value", () => {
    expect(releaseStrategyLabel(7)).toBe("7");
  });
});

describe("copiesLabel", () => {
  it("maps known copies-category enum values", () => {
    expect(copiesLabel(0)).toBe("Single copy");
    expect(copiesLabel(1)).toBe("Limited copies");
    expect(copiesLabel(2)).toBe("Unlimited copies");
  });

  it("falls back to the bare number for an unknown value", () => {
    expect(copiesLabel(5)).toBe("5");
  });
});

describe("availabilityLabel", () => {
  it("renders remaining copies for One / N listings", () => {
    expect(availabilityLabel(0, 1n)).toBe("1 copy available");
    expect(availabilityLabel(1, 5n)).toBe("5 copies available");
    expect(availabilityLabel(1, 1n)).toBe("1 copy available"); // last copy — singular
    expect(availabilityLabel(1, 0n)).toBe("0 copies available");
  });

  it("renders 'unlimited available' for Infinite listings (numCopies counts SOLD, not remaining)", () => {
    expect(availabilityLabel(2, 0n)).toBe("unlimited available");
    expect(availabilityLabel(2, 7n)).toBe("unlimited available"); // 7 sold — still unlimited
  });

  it("appends the sold tally for Infinite listings when withSoldCount is set (detail page)", () => {
    expect(availabilityLabel(2, 0n, { withSoldCount: true })).toBe("unlimited available — 0 sold");
    expect(availabilityLabel(2, 42n, { withSoldCount: true })).toBe(
      "unlimited available — 42 sold",
    );
  });

  it("withSoldCount does not change One / N rendering", () => {
    expect(availabilityLabel(1, 5n, { withSoldCount: true })).toBe("5 copies available");
  });
});
