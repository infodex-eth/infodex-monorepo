import { describe, expect, it } from "vitest";
import { parseEther } from "viem";
import {
  BASE_COURT_COST_WEI,
  SUGGESTED_STAKE_HEADROOM_PERCENT,
  stakeThresholdWei,
  suggestedStakeWei,
  weiPerCentFrom,
} from "./stake";

// M22.7.0: the helpers are pure over an explicitly-supplied `weiPerCent` (the
// live `weiPerCentFrom(ethPriceUsd8Dec())`), not a hardcoded $2000 constant.
// $2000 is kept as a parity vector; $4000 proves the math tracks the supplied
// price.
const WPC_2000 = weiPerCentFrom(2000_00000000n);
const WPC_4000 = weiPerCentFrom(4000_00000000n);

/** The contract's own expression (`FHEListingsGate.createListing`), transcribed
 *  verbatim: scale by `weiPerCent` BEFORE the /100 (M26.1 Finding 5). The
 *  parity tests diff `stakeThresholdWei` against this reference. */
function contractThresholdWei(priceCentsUSD: bigint, weiPerCent: bigint): bigint {
  const courtCostWei = BASE_COURT_COST_WEI + (priceCentsUSD * 3n * weiPerCent) / 100n;
  const deterrenceWei = (priceCentsUSD * 10n * weiPerCent) / 100n;
  return courtCostWei + deterrenceWei;
}

describe("weiPerCentFrom", () => {
  it("mirrors the contract's 1e24 / ethPriceUsd8Dec", () => {
    expect(weiPerCentFrom(2000_00000000n)).toBe(10n ** 24n / 2000_00000000n);
    expect(weiPerCentFrom(4000_00000000n)).toBe(weiPerCentFrom(2000_00000000n) / 2n);
  });
});

describe("stakeThresholdWei (byte-for-byte contract parity)", () => {
  it("matches the contract formula at price = 0 (BASE only, price-independent)", () => {
    // courtCostWei = BASE; deterrenceWei = 0 → total = BASE, regardless of price.
    expect(stakeThresholdWei(0n, WPC_2000)).toBe(BASE_COURT_COST_WEI);
    expect(stakeThresholdWei(0n, WPC_4000)).toBe(BASE_COURT_COST_WEI);
  });

  it("matches the contract formula at price = $100 (10000 cents; /100 divides evenly)", () => {
    // courtCostWei  = BASE + (10000 * 3 * weiPerCent) / 100 = BASE + 300 * weiPerCent
    // deterrenceWei = (10000 * 10 * weiPerCent) / 100      = 1000 * weiPerCent
    const expected = BASE_COURT_COST_WEI + 300n * WPC_2000 + 1000n * WPC_2000;
    expect(stakeThresholdWei(10_000n, WPC_2000)).toBe(expected);
    // ≈ 0.009 ETH at $2000 (0.0025 base + court-cost + deterrence).
    expect(stakeThresholdWei(10_000n, WPC_2000)).toBe(parseEther("0.009"));
  });

  it("matches the contract on awkward cents where /100 does NOT divide evenly", () => {
    // Regression for the "Use suggested → under-staked" bug: the pre-fix
    // helper divided by 100 BEFORE scaling by weiPerCent, flooring away up to
    // 99·weiPerCent per term — under-staking at an UNCHANGED price. 499¢
    // ($4.99): 499*3 = 1497 and 499*10 = 4990 both carry remainders mod 100.
    for (const cents of [1n, 99n, 333n, 499n, 12_345n]) {
      expect(stakeThresholdWei(cents, WPC_2000)).toBe(contractThresholdWei(cents, WPC_2000));
      expect(stakeThresholdWei(cents, WPC_4000)).toBe(contractThresholdWei(cents, WPC_4000));
    }
  });

  it("witness: the old divide-then-scale ordering undershoots the contract at 499¢", () => {
    const oldFormula =
      BASE_COURT_COST_WEI + ((499n * 3n) / 100n) * WPC_2000 + ((499n * 10n) / 100n) * WPC_2000;
    expect(oldFormula).toBeLessThan(stakeThresholdWei(499n, WPC_2000));
    // The shortfall is the two floored remainders (0.97 + 0.90 of weiPerCent)
    // — at $2000 that is ~0.0009 ETH, dwarfing any price drift.
    expect(stakeThresholdWei(499n, WPC_2000) - oldFormula).toBe(
      (97n * WPC_2000) / 100n + (90n * WPC_2000) / 100n,
    );
  });

  it("tracks the supplied live price — the price-scaled terms halve at $4000", () => {
    const at2000 = stakeThresholdWei(10_000n, WPC_2000);
    const at4000 = stakeThresholdWei(10_000n, WPC_4000);
    expect(at4000).toBe(BASE_COURT_COST_WEI + (at2000 - BASE_COURT_COST_WEI) / 2n);
    expect(at4000).not.toBe(at2000);
  });

  it("treats negative price as zero (clamps to BASE_COURT_COST_WEI)", () => {
    expect(stakeThresholdWei(-1n, WPC_2000)).toBe(BASE_COURT_COST_WEI);
  });
});

describe("suggestedStakeWei (threshold + drift headroom)", () => {
  it("is always ≥ the exact threshold (never suggests an under-stake)", () => {
    for (const cents of [0n, 1n, 99n, 499n, 10_000n, 12_345n]) {
      expect(suggestedStakeWei(cents, WPC_2000)).toBeGreaterThanOrEqual(
        stakeThresholdWei(cents, WPC_2000),
      );
    }
  });

  it("adds the headroom percent and rounds UP to 1e12 wei (6-dp ETH strings)", () => {
    const threshold = stakeThresholdWei(10_000n, WPC_2000); // 0.009 ETH exactly
    const buffered = threshold + (threshold * SUGGESTED_STAKE_HEADROOM_PERCENT + 99n) / 100n;
    const step = 10n ** 12n;
    expect(suggestedStakeWei(10_000n, WPC_2000)).toBe(((buffered + step - 1n) / step) * step);
    // 0.009 ETH · 1.05 = 0.00945 ETH — already 6-dp, so the round-up is a no-op.
    expect(suggestedStakeWei(10_000n, WPC_2000)).toBe(parseEther("0.00945"));
    // The result always lands on a 1e12 boundary → tidy input strings.
    expect(suggestedStakeWei(499n, WPC_2000) % step).toBe(0n);
  });

  it("negative price clamps to the buffered BASE", () => {
    expect(suggestedStakeWei(-1n, WPC_2000)).toBe(suggestedStakeWei(0n, WPC_2000));
    expect(suggestedStakeWei(0n, WPC_2000)).toBeGreaterThanOrEqual(BASE_COURT_COST_WEI);
  });
});
