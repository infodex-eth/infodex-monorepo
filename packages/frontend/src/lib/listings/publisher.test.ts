// Tests for the publisher-view pure helpers. `isUnderStaked` re-derives the
// on-chain stake gate, so it must (1) flag an Active listing below its frozen
// dispute cost, (2) clear one funded at/above it, and (3) never flag a
// non-Active (Sold/Delisted) listing. `isNotAPublisher` classifies the
// `getPublisherProfile` revert message.

import { describe, expect, it } from "vitest";
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  toFunctionSelector,
} from "viem";
import { isNotAPublisher, isUnderStaked, type UnderStakeFields } from "./publisher";

// The minimal ABI viem needs to (try to) decode the revert.
const NOT_A_PUBLISHER_ABI = [{ type: "error", name: "NotAPublisher", inputs: [] }] as const;

/** Build the error a reverted `getPublisherProfile` read actually throws: a
 *  `ContractFunctionExecutionError` wrapping a `ContractFunctionRevertedError`.
 *  `data: "0x"` reproduces the empty-revert-data case (no decodable name) some
 *  RPCs return — the case the old `shortMessage` regex silently missed. */
function getPublisherProfileRevert(data: `0x${string}` = "0x"): ContractFunctionExecutionError {
  const reverted = new ContractFunctionRevertedError({
    abi: NOT_A_PUBLISHER_ABI,
    data,
    functionName: "getPublisherProfile",
  });
  return new ContractFunctionExecutionError(reverted, {
    abi: NOT_A_PUBLISHER_ABI,
    functionName: "getPublisherProfile",
    args: [],
  });
}

// Minimal `Listing`-shaped fixture — only the four fields the predicate reads.
// Threshold = snapshotCourtCostWei + snapshotDeterrenceWei = 60 wei.
function listing(overrides: Partial<UnderStakeFields> = {}): UnderStakeFields {
  return {
    status: 0, // Active
    stakedWei: 100n,
    snapshotCourtCostWei: 40n,
    snapshotDeterrenceWei: 20n,
    ...overrides,
  };
}

describe("isUnderStaked", () => {
  it("flags an Active listing staked below its frozen dispute cost", () => {
    expect(isUnderStaked(listing({ stakedWei: 59n }))).toBe(true);
    expect(isUnderStaked(listing({ stakedWei: 0n }))).toBe(true);
  });

  it("clears an Active listing funded at or above the threshold", () => {
    expect(isUnderStaked(listing({ stakedWei: 60n }))).toBe(false); // exactly covered
    expect(isUnderStaked(listing({ stakedWei: 100n }))).toBe(false);
  });

  it("never flags a non-Active listing, even when below threshold", () => {
    expect(isUnderStaked(listing({ status: 1, stakedWei: 0n }))).toBe(false); // Sold
    expect(isUnderStaked(listing({ status: 2, stakedWei: 0n }))).toBe(false); // Delisted
  });
});

describe("isNotAPublisher", () => {
  it("classifies the real viem revert with EMPTY data (no decodable name)", () => {
    // The bug: the decoded error name is absent, so a `shortMessage` regex sees
    // only "…getPublisherProfile reverted." and returns false. Walking the error
    // chain catches it because the read has a single revert path.
    const err = getPublisherProfileRevert("0x");
    expect(/NotAPublisher/i.test(err.shortMessage)).toBe(false); // why the old regex failed
    expect(isNotAPublisher(err)).toBe(true);
  });

  it("classifies the real viem revert with a DECODABLE NotAPublisher name", () => {
    const err = getPublisherProfileRevert(toFunctionSelector("NotAPublisher()"));
    expect(isNotAPublisher(err)).toBe(true);
  });

  it("classifies a NotAPublisher revert string (regex fallback for non-viem shapes)", () => {
    expect(isNotAPublisher(new Error("execution reverted: NotAPublisher()"))).toBe(true);
    expect(isNotAPublisher(new Error("ContractFunctionExecutionError: notapublisher"))).toBe(true);
  });

  it("does not classify unrelated errors", () => {
    expect(isNotAPublisher(new Error("network request failed"))).toBe(false);
    expect(isNotAPublisher(new Error("AlreadyAPublisher()"))).toBe(false);
  });
});
