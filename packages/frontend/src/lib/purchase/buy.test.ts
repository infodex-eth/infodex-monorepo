import { describe, expect, it } from "vitest";
import { parseEther } from "viem";
import { WEI_PER_CENT } from "@/lib/publish/stake";
import { costWeiFor } from "./buy";

describe("costWeiFor", () => {
  it("is 0 for a free listing", () => {
    expect(costWeiFor(0n)).toBe(0n);
  });

  it("matches the contract: $100 (10000 cents) = 0.05 ETH at the pinned $2000", () => {
    // $100 / $2000 per ETH = 0.05 ETH.
    expect(costWeiFor(10_000n)).toBe(parseEther("0.05"));
    expect(costWeiFor(10_000n)).toBe(10_000n * WEI_PER_CENT);
  });

  it("is exactly WEI_PER_CENT for the smallest nonzero price (1 cent)", () => {
    expect(costWeiFor(1n)).toBe(WEI_PER_CENT);
  });

  it("clamps a negative price to 0", () => {
    expect(costWeiFor(-1n)).toBe(0n);
  });
});
