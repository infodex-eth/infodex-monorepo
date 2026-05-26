import { describe, expect, it } from "vitest";
import { parseEther } from "viem";
import {
  BASE_COURT_COST_WEI,
  ETH_PRICE_IN_USD_8_DECIMALS,
  WEI_PER_CENT,
  suggestedStakeWei,
} from "./stake";

describe("suggestedStakeWei", () => {
  it("matches the contract formula at price = 0", () => {
    // courtCostWei = BASE; deterrenceWei = 0 → total = BASE.
    expect(suggestedStakeWei(0n)).toBe(BASE_COURT_COST_WEI);
  });

  it("matches the contract formula at price = $100 (10000 cents)", () => {
    const priceCents = 10_000n;
    // courtCostWei  = BASE + (10000 * 3 / 100) * weiPerCent = BASE + 300 * weiPerCent
    // deterrenceWei = (10000 * 10 / 100) * weiPerCent     = 1000 * weiPerCent
    const expected = BASE_COURT_COST_WEI + 300n * WEI_PER_CENT + 1000n * WEI_PER_CENT;
    expect(suggestedStakeWei(priceCents)).toBe(expected);
  });

  it("uses the wei-pinned $2000/ETH constant", () => {
    // At $2000/ETH and 13% of $100, recommended stake ≈ 0.0025 ETH + 0.0065 ETH = 0.009 ETH.
    expect(suggestedStakeWei(10_000n)).toBe(parseEther("0.009"));
  });

  it("treats negative price as zero (clamps to BASE_COURT_COST_WEI)", () => {
    expect(suggestedStakeWei(-1n)).toBe(BASE_COURT_COST_WEI);
  });

  it("exports a stable wei-per-cent constant", () => {
    expect(WEI_PER_CENT).toBe(10n ** 24n / ETH_PRICE_IN_USD_8_DECIMALS);
  });
});
