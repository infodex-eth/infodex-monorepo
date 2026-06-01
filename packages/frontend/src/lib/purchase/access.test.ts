import { describe, expect, it } from "vitest";
import {
  blocksUntilAccess,
  canRequestAccess,
  finalityDelta,
  isImmediateAccess,
} from "./access";

const PB = 1000n; // an arbitrary purchase block

describe("finalityDelta", () => {
  it("maps Soft→0, Safe→4, Hard→64, unknown→0", () => {
    expect(finalityDelta(0)).toBe(0);
    expect(finalityDelta(1)).toBe(4);
    expect(finalityDelta(2)).toBe(64);
    expect(finalityDelta(99)).toBe(0);
  });
});

describe("isImmediateAccess", () => {
  it("is true only for Soft (delta 0)", () => {
    expect(isImmediateAccess(0)).toBe(true);
    expect(isImmediateAccess(1)).toBe(false);
    expect(isImmediateAccess(2)).toBe(false);
  });
});

describe("canRequestAccess (strict > mirror of the contract)", () => {
  it("Soft is always satisfied", () => {
    expect(canRequestAccess(PB, PB, 0)).toBe(true);
  });

  it("Safe needs current > purchase + 4 (NOT >=)", () => {
    expect(canRequestAccess(PB + 4n, PB, 1)).toBe(false);
    expect(canRequestAccess(PB + 5n, PB, 1)).toBe(true);
  });

  it("Hard needs current > purchase + 64 (NOT >=)", () => {
    expect(canRequestAccess(PB + 64n, PB, 2)).toBe(false);
    expect(canRequestAccess(PB + 65n, PB, 2)).toBe(true);
  });
});

describe("blocksUntilAccess", () => {
  it("Soft is immediately 0", () => {
    expect(blocksUntilAccess(PB, PB, 0)).toBe(0n);
  });

  it("Safe counts down to the first eligible block (purchase + 5)", () => {
    expect(blocksUntilAccess(PB, PB, 1)).toBe(5n);
    expect(blocksUntilAccess(PB + 4n, PB, 1)).toBe(1n);
    expect(blocksUntilAccess(PB + 5n, PB, 1)).toBe(0n);
    expect(blocksUntilAccess(PB + 100n, PB, 1)).toBe(0n);
  });

  it("Hard counts down to the first eligible block (purchase + 65)", () => {
    expect(blocksUntilAccess(PB, PB, 2)).toBe(65n);
    expect(blocksUntilAccess(PB + 64n, PB, 2)).toBe(1n);
    expect(blocksUntilAccess(PB + 65n, PB, 2)).toBe(0n);
  });
});
