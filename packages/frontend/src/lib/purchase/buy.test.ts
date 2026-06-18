import { describe, expect, it } from "vitest";
import { parseEther } from "viem";
import { weiPerCentFrom } from "@/lib/publish/stake";
import { costWeiFor } from "./buy";

// M22.7.0: `costWeiFor` is now pure over an explicitly-supplied `weiPerCent`
// (the live `weiPerCentFrom(ethPriceUsd8Dec())`), not a hardcoded $2000.
// $2000/ETH (8-dec) — the legacy pinned price, kept as a parity vector.
const WPC_2000 = weiPerCentFrom(2000_00000000n);
// $4000/ETH — a non-$2000 vector proving the quote tracks the supplied price.
const WPC_4000 = weiPerCentFrom(4000_00000000n);

describe("costWeiFor", () => {
  it("is 0 for a free listing regardless of price", () => {
    expect(costWeiFor(0n, WPC_2000)).toBe(0n);
    expect(costWeiFor(0n, WPC_4000)).toBe(0n);
  });

  it("matches the contract: $100 (10000 cents) = 0.05 ETH at $2000", () => {
    // $100 / $2000 per ETH = 0.05 ETH.
    expect(costWeiFor(10_000n, WPC_2000)).toBe(parseEther("0.05"));
    expect(costWeiFor(10_000n, WPC_2000)).toBe(10_000n * WPC_2000);
  });

  it("tracks the supplied live price: $100 = 0.025 ETH at $4000 (half of the $2000 quote)", () => {
    expect(costWeiFor(10_000n, WPC_4000)).toBe(parseEther("0.025"));
    expect(costWeiFor(10_000n, WPC_4000)).toBe(costWeiFor(10_000n, WPC_2000) / 2n);
  });

  it("is exactly weiPerCent for the smallest nonzero price (1 cent)", () => {
    expect(costWeiFor(1n, WPC_2000)).toBe(WPC_2000);
    expect(costWeiFor(1n, WPC_4000)).toBe(WPC_4000);
  });

  it("clamps a negative price to 0", () => {
    expect(costWeiFor(-1n, WPC_2000)).toBe(0n);
  });
});
