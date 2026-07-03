import { describe, expect, it } from "vitest";
import {
  canApproveDelivery,
  escrowSelfRating,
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

describe("escrowSelfRating (M27 plus-one sentinel decode)", () => {
  it("decodes 0 (not rated: auto-settle / disputed / pre-decision) to undefined", () => {
    expect(escrowSelfRating({ ratingPlusOne: 0 })).toBeUndefined();
  });

  it("decodes 1 to a real 0/10 rating (distinct from unrated)", () => {
    expect(escrowSelfRating({ ratingPlusOne: 1 })).toBe(0);
  });

  it("decodes 11 to the 10/10 maximum", () => {
    expect(escrowSelfRating({ ratingPlusOne: 11 })).toBe(10);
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
