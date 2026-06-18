import { describe, expect, it } from "vitest";
import { parseEther } from "viem";
import { fmtEth, trimEth } from "./format-eth";

// M22.7.3 D1: `fmtEth`/`trimEth` were lifted out of three inline copies. These
// vectors pin the byte-identical rendering the three pre-existing surfaces rely
// on (trailing-zero trim, `.0` floor, integer passthrough, `" ETH"` suffix).
describe("trimEth", () => {
  it("passes through an integer string unchanged", () => {
    expect(trimEth("42")).toBe("42");
  });

  it("strips trailing zeros after the decimal point", () => {
    expect(trimEth("0.5000")).toBe("0.5");
    expect(trimEth("1.230000")).toBe("1.23");
  });

  it("floors an all-zero fraction to `.0` rather than a dangling dot", () => {
    expect(trimEth("3.000")).toBe("3.0");
  });
});

describe("fmtEth", () => {
  it("renders a trimmed `<value> ETH` label", () => {
    expect(fmtEth(parseEther("0.5"))).toBe("0.5 ETH");
    expect(fmtEth(parseEther("1.23"))).toBe("1.23 ETH");
    expect(fmtEth(0n)).toBe("0 ETH");
  });
});
