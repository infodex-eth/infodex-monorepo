import { describe, expect, it } from "vitest";
import { parseEther } from "viem";
import { BASE_COURT_COST_WEI, suggestedStakeWei, weiPerCentFrom } from "./stake";

// M22.7.0: `suggestedStakeWei` is now pure over an explicitly-supplied
// `weiPerCent` (the live `weiPerCentFrom(ethPriceUsd8Dec())`), not a hardcoded
// $2000 constant. $2000 is kept as a parity vector; $4000 proves it tracks the
// supplied price.
const WPC_2000 = weiPerCentFrom(2000_00000000n);
const WPC_4000 = weiPerCentFrom(4000_00000000n);

describe("weiPerCentFrom", () => {
  it("mirrors the contract's 1e24 / ethPriceUsd8Dec", () => {
    expect(weiPerCentFrom(2000_00000000n)).toBe(10n ** 24n / 2000_00000000n);
    expect(weiPerCentFrom(4000_00000000n)).toBe(weiPerCentFrom(2000_00000000n) / 2n);
  });
});

describe("suggestedStakeWei", () => {
  it("matches the contract formula at price = 0 (BASE only, price-independent)", () => {
    // courtCostWei = BASE; deterrenceWei = 0 → total = BASE, regardless of price.
    expect(suggestedStakeWei(0n, WPC_2000)).toBe(BASE_COURT_COST_WEI);
    expect(suggestedStakeWei(0n, WPC_4000)).toBe(BASE_COURT_COST_WEI);
  });

  it("matches the contract formula at price = $100 (10000 cents)", () => {
    const priceCents = 10_000n;
    // courtCostWei  = BASE + (10000 * 3 / 100) * weiPerCent = BASE + 300 * weiPerCent
    // deterrenceWei = (10000 * 10 / 100) * weiPerCent     = 1000 * weiPerCent
    const expected = BASE_COURT_COST_WEI + 300n * WPC_2000 + 1000n * WPC_2000;
    expect(suggestedStakeWei(priceCents, WPC_2000)).toBe(expected);
  });

  it("≈ 0.009 ETH at $2000 (0.0025 base + 0.0065 court-cost + deterrence)", () => {
    expect(suggestedStakeWei(10_000n, WPC_2000)).toBe(parseEther("0.009"));
  });

  it("tracks the supplied live price — the price-scaled terms halve at $4000", () => {
    // BASE is flat; the 13%-of-price terms scale with weiPerCent.
    const at2000 = suggestedStakeWei(10_000n, WPC_2000); // BASE + 1300 * WPC_2000
    const at4000 = suggestedStakeWei(10_000n, WPC_4000); // BASE + 1300 * WPC_4000
    expect(at4000).toBe(BASE_COURT_COST_WEI + (at2000 - BASE_COURT_COST_WEI) / 2n);
    // …and it is NOT the $2000 value — proves the suggestion is no longer pinned.
    expect(at4000).not.toBe(at2000);
  });

  it("treats negative price as zero (clamps to BASE_COURT_COST_WEI)", () => {
    expect(suggestedStakeWei(-1n, WPC_2000)).toBe(BASE_COURT_COST_WEI);
  });
});
