// Tests for the publisher-view pure helpers. `isUnderStaked` re-derives the
// on-chain stake gate, so it must (1) flag an Active listing below its frozen
// dispute cost, (2) clear one funded at/above it, and (3) never flag a
// non-Active (Sold/Delisted) listing. `isNotAPublisher` classifies the
// `getPublisherProfile` revert message.

import { describe, expect, it } from "vitest";
import { isNotAPublisher, isUnderStaked, type UnderStakeFields } from "./publisher";

// Minimal `Listing`-shaped fixture — only the four fields the predicate reads.
// Threshold = snapshotCourtCostWei + snapshotDeterrenceWei = 60 wei.
function listing(overrides: Partial<UnderStakeFields> = {}): UnderStakeFields {
  return {
    status: 0, // Active
    stakedWei: 100n,
    snapshotCourtCostWei: 40n,
    snapshotDeterrenceWei: 20n,
    ...overrides,
  };
}

describe("isUnderStaked", () => {
  it("flags an Active listing staked below its frozen dispute cost", () => {
    expect(isUnderStaked(listing({ stakedWei: 59n }))).toBe(true);
    expect(isUnderStaked(listing({ stakedWei: 0n }))).toBe(true);
  });

  it("clears an Active listing funded at or above the threshold", () => {
    expect(isUnderStaked(listing({ stakedWei: 60n }))).toBe(false); // exactly covered
    expect(isUnderStaked(listing({ stakedWei: 100n }))).toBe(false);
  });

  it("never flags a non-Active listing, even when below threshold", () => {
    expect(isUnderStaked(listing({ status: 1, stakedWei: 0n }))).toBe(false); // Sold
    expect(isUnderStaked(listing({ status: 2, stakedWei: 0n }))).toBe(false); // Delisted
  });
});

describe("isNotAPublisher", () => {
  it("classifies a NotAPublisher revert (any wrapping/casing)", () => {
    expect(isNotAPublisher(new Error("execution reverted: NotAPublisher()"))).toBe(true);
    expect(isNotAPublisher(new Error("ContractFunctionExecutionError: notapublisher"))).toBe(true);
  });

  it("does not classify unrelated errors", () => {
    expect(isNotAPublisher(new Error("network request failed"))).toBe(false);
    expect(isNotAPublisher(new Error("AlreadyAPublisher()"))).toBe(false);
  });
});
