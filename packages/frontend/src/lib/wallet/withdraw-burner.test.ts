import { describe, expect, it } from "vitest";

import { BURNER_WITHDRAW_GAS_LIMIT, computeBurnerSweepValue } from "./withdraw-burner";

// M25.2 D1: only the pure `computeBurnerSweepValue` wei-math is unit-tested —
// `withdrawBurnerToWallet` is impure + Sepolia-only (manual-e2e, like
// `withdrawFromEscrow`). The reserve is 2× the plain-transfer gas to absorb the
// broadcaster's internal fee re-read.
describe("computeBurnerSweepValue", () => {
  const maxFee = 2_000_000_000n; // 2 gwei
  const reserve = maxFee * BURNER_WITHDRAW_GAS_LIMIT * 2n;

  it("sweeps the full balance minus the 2× gas reserve", () => {
    const balance = 10n ** 18n; // 1 ETH
    expect(computeBurnerSweepValue(balance, maxFee)).toBe(balance - reserve);
  });

  it("returns null when the balance equals the reserve (nothing left to send)", () => {
    expect(computeBurnerSweepValue(reserve, maxFee)).toBeNull();
  });

  it("returns null when the balance is below the reserve", () => {
    expect(computeBurnerSweepValue(reserve - 1n, maxFee)).toBeNull();
    expect(computeBurnerSweepValue(0n, maxFee)).toBeNull();
  });

  it("sends exactly 1 wei over the reserve", () => {
    expect(computeBurnerSweepValue(reserve + 1n, maxFee)).toBe(1n);
  });

  it("honors a custom gas limit", () => {
    const gasLimit = 50_000n;
    const balance = 10n ** 18n;
    expect(computeBurnerSweepValue(balance, maxFee, gasLimit)).toBe(
      balance - maxFee * gasLimit * 2n,
    );
  });
});
