import { describe, expect, it } from "vitest";
import { errMessage, formatPriceUSD } from "./fmt";

// M23.4: `formatPriceUSD` + `errMessage` were de-duplicated into `fmt.ts`.
// `fmtEth`/`trimEth` are covered by `format-eth.test.ts`, which since M24.1
// imports them from `./fmt` directly (the re-export shim was deleted).

describe("formatPriceUSD", () => {
  it("renders whole-dollar and sub-dollar USD-cent amounts", () => {
    expect(formatPriceUSD(1999n)).toBe("$19.99");
    expect(formatPriceUSD(100n)).toBe("$1.00");
    expect(formatPriceUSD(5n)).toBe("$0.05");
  });

  it("renders zero as Free (not $0.00)", () => {
    expect(formatPriceUSD(0n)).toBe("Free");
  });

  it("groups thousands", () => {
    expect(formatPriceUSD(123456789n)).toBe("$1,234,567.89");
  });
});

describe("errMessage", () => {
  it("prefers viem shortMessage", () => {
    expect(errMessage({ shortMessage: "reverted: Foo()", message: "long message" })).toBe(
      "reverted: Foo()"
    );
  });

  it("falls back to message when shortMessage is absent or empty", () => {
    expect(errMessage({ message: "plain message" })).toBe("plain message");
    expect(errMessage({ shortMessage: "", message: "plain message" })).toBe("plain message");
  });

  it("falls back to String(err) for non-error values", () => {
    expect(errMessage("boom")).toBe("boom");
    expect(errMessage(42)).toBe("42");
    expect(errMessage(null)).toBe("null");
    expect(errMessage(undefined)).toBe("undefined");
  });
});
