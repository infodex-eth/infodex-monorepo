// AppealCtaPanel content tests (M13.1).
//
// The component ships before any dispute UI consumes it (per milestone
// plan). To keep the v1 court-mechanics prose from drifting silently
// before the host surface lands, we pin the structured content for the
// four matrix cases that will exist at mount time:
//   - buyer  × round 1 (first appeal, 2× courtCost)
//   - buyer  × round 2 (second appeal, 4× courtCost)
//   - publisher × round 1
//   - publisher × round 2

import { describe, expect, it } from "vitest";
import { parseEther } from "viem";

import { appealCtaContent } from "./appeal-cta-panel";

const COURT_COST_WEI = parseEther("0.01");

describe("appealCtaContent", () => {
  it("round 1 scales costs by 2× and splits 50/50 between own top-up and contingent", () => {
    const c = appealCtaContent({
      snapshotCourtCostWei: COURT_COST_WEI,
      appellantSide: "buyer",
      currentRound: 0,
    });
    expect(c.roundCostWei).toBe(COURT_COST_WEI * 2n);
    expect(c.ownTopUpHalfWei).toBe(COURT_COST_WEI);
    expect(c.contingentHalfWei).toBe(COURT_COST_WEI);
    expect(c.heading).toContain("round 1 of 2");
  });

  it("round 2 scales costs by 4×", () => {
    const c = appealCtaContent({
      snapshotCourtCostWei: COURT_COST_WEI,
      appellantSide: "publisher",
      currentRound: 1,
    });
    expect(c.roundCostWei).toBe(COURT_COST_WEI * 4n);
    expect(c.ownTopUpHalfWei).toBe(COURT_COST_WEI * 2n);
    expect(c.contingentHalfWei).toBe(COURT_COST_WEI * 2n);
    expect(c.heading).toContain("round 2 of 2");
  });

  it("buyer appeals: contingent contributes to the publisher half", () => {
    const c = appealCtaContent({
      snapshotCourtCostWei: COURT_COST_WEI,
      appellantSide: "buyer",
      currentRound: 0,
    });
    expect(c.contingentExplainer).toContain("publisher half");
    expect(c.winningNotEnoughWarning).toContain("publisher");
  });

  it("publisher appeals: contingent contributes to the buyer half", () => {
    const c = appealCtaContent({
      snapshotCourtCostWei: COURT_COST_WEI,
      appellantSide: "publisher",
      currentRound: 0,
    });
    expect(c.contingentExplainer).toContain("buyer half");
    expect(c.winningNotEnoughWarning).toContain("buyer");
  });

  it("voter set explainer pins the v1 fast-lane set verbatim", () => {
    const c = appealCtaContent({
      snapshotCourtCostWei: COURT_COST_WEI,
      appellantSide: "buyer",
      currentRound: 0,
    });
    expect(c.voterSet).toContain("{admin, ai1, ai2}");
    expect(c.voterSet).toMatch(/no juror rotation/i);
    expect(c.voterSet).toMatch(/M19/);
  });

  it("tie appeal note pins buyer-only + 50/50 fallback wording", () => {
    const c = appealCtaContent({
      snapshotCourtCostWei: COURT_COST_WEI,
      appellantSide: "publisher",
      currentRound: 1,
    });
    expect(c.tieAppealNote).toMatch(/buyer-only/i);
    expect(c.tieAppealNote).toMatch(/50\/50 fallback/i);
  });
});
