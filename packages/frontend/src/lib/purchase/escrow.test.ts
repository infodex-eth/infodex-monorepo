import { describe, expect, it } from "vitest";
import {
  canApproveDelivery,
  escrowStatusLabel,
  isValidRating,
  RATING_MAX,
  RATING_MIN,
} from "./escrow";

describe("escrowStatusLabel", () => {
  it("labels the happy-path statuses", () => {
    expect(escrowStatusLabel(0)).toBe("Awaiting your decision");
    expect(escrowStatusLabel(1)).toBe("Completed");
    expect(escrowStatusLabel(7)).toBe("Awaiting finalization");
  });

  it("falls back for an out-of-range status", () => {
    expect(escrowStatusLabel(8)).toBe("Unknown (8)");
  });
});

describe("canApproveDelivery", () => {
  it("is true only while AwaitingBuyerDecision (status 0)", () => {
    expect(canApproveDelivery(0)).toBe(true);
    for (const s of [1, 2, 3, 4, 5, 6, 7]) {
      expect(canApproveDelivery(s)).toBe(false);
    }
  });
});

describe("isValidRating (contract: require(rating < 11))", () => {
  it("accepts the inclusive 0–10 range", () => {
    expect(isValidRating(RATING_MIN)).toBe(true);
    expect(isValidRating(RATING_MAX)).toBe(true);
    expect(isValidRating(5)).toBe(true);
  });

  it("rejects 11, negatives, and non-integers", () => {
    expect(isValidRating(11)).toBe(false);
    expect(isValidRating(-1)).toBe(false);
    expect(isValidRating(5.5)).toBe(false);
  });
});
