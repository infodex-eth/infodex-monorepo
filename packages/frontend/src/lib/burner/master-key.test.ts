// Tests for src/lib/burner/master-key.ts
//
// Pure determinism + cache behaviour. The wallet's `signTypedData` is
// mocked with a fixed 65-byte signature so we can assert byte-stable
// HKDF output without touching a real wallet.

import { describe, expect, it, beforeEach } from "vitest";
import { bytesToHex, type Address, type Hex } from "viem";
import {
  EIP712_MESSAGE,
  EIP712_PRIMARY_TYPE,
  EIP712_TYPES,
  MASTER_HKDF_INFO,
  MASTER_HKDF_SALT,
  MASTER_LENGTH,
  clearMasterCache,
  deriveMaster,
  eip712Domain,
  getCachedMaster,
  masterFromSignature,
} from "./master-key";

const FIXED_WALLET = "0x1111111111111111111111111111111111111111" as Address;
const OTHER_WALLET = "0x2222222222222222222222222222222222222222" as Address;
// Arbitrary fixed 65-byte signature ("r||s||v" shape).
const FIXED_SIGNATURE: Hex = ("0x" +
  "11".repeat(32) + // r
  "22".repeat(32) + // s
  "1b") as Hex; // v = 27

const OTHER_SIGNATURE: Hex = ("0x" + "ab".repeat(64) + "1c") as Hex;

function mockSignTypedData(sig: Hex = FIXED_SIGNATURE) {
  const calls: unknown[] = [];
  const fn = async (args: unknown) => {
    calls.push(args);
    return sig;
  };
  return Object.assign(fn, { calls });
}

beforeEach(() => {
  clearMasterCache();
});

describe("EIP-712 typed-data document", () => {
  it("exposes the spec-mandated domain shape", () => {
    expect(eip712Domain(11155111)).toEqual({
      name: "infodex",
      version: "1",
      chainId: 11155111,
    });
  });

  it("uses primaryType 'Burner' with a single string 'purpose' field", () => {
    expect(EIP712_PRIMARY_TYPE).toBe("Burner");
    expect(EIP712_TYPES).toEqual({
      Burner: [{ name: "purpose", type: "string" }],
    });
  });

  it("uses the exact spec message", () => {
    expect(EIP712_MESSAGE).toEqual({ purpose: "Derive infodex burner key" });
  });

  it("HKDF parameters match the spec (salt 'infodex-master-v1', info 'master', 32 bytes)", () => {
    expect(new TextDecoder().decode(MASTER_HKDF_SALT)).toBe("infodex-master-v1");
    expect(new TextDecoder().decode(MASTER_HKDF_INFO)).toBe("master");
    expect(MASTER_LENGTH).toBe(32);
  });
});

describe("masterFromSignature", () => {
  it("is deterministic for the same signature bytes", () => {
    const a = masterFromSignature(FIXED_SIGNATURE);
    const b = masterFromSignature(FIXED_SIGNATURE);
    expect(bytesToHex(a)).toBe(bytesToHex(b));
    expect(a.length).toBe(32);
  });

  it("produces different bytes for different signatures", () => {
    const a = masterFromSignature(FIXED_SIGNATURE);
    const b = masterFromSignature(OTHER_SIGNATURE);
    expect(bytesToHex(a)).not.toBe(bytesToHex(b));
  });

  it("matches a known HKDF vector for a fixed signature", () => {
    // Frozen vector: if this changes the burner identity of every
    // existing publisher changes too. Update only with a master-key
    // rotation (and bump the HKDF salt accordingly).
    const out = masterFromSignature(FIXED_SIGNATURE);
    expect(bytesToHex(out)).toBe(
      "0x0e2c04d93d523eeb59602137ab08d87b7b3f3603bf347d379fab5b312d83f71e"
    );
  });
});

describe("deriveMaster", () => {
  it("invokes signTypedData with the spec-conforming arguments", async () => {
    const signTypedData = mockSignTypedData();
    await deriveMaster({
      signTypedData,
      wallet: FIXED_WALLET,
      chainId: 11155111,
    });
    expect(signTypedData.calls).toHaveLength(1);
    expect(signTypedData.calls[0]).toEqual({
      account: FIXED_WALLET,
      domain: { name: "infodex", version: "1", chainId: 11155111 },
      types: EIP712_TYPES,
      primaryType: "Burner",
      message: EIP712_MESSAGE,
    });
  });

  it("caches per {wallet, chainId}: second call does not re-prompt", async () => {
    const signTypedData = mockSignTypedData();
    const first = await deriveMaster({
      signTypedData,
      wallet: FIXED_WALLET,
      chainId: 11155111,
    });
    const second = await deriveMaster({
      signTypedData,
      wallet: FIXED_WALLET,
      chainId: 11155111,
    });
    expect(signTypedData.calls).toHaveLength(1);
    expect(first).toBe(second); // same reference from cache
  });

  it("re-derives when chainId changes", async () => {
    const signTypedData = mockSignTypedData();
    await deriveMaster({
      signTypedData,
      wallet: FIXED_WALLET,
      chainId: 11155111,
    });
    await deriveMaster({
      signTypedData,
      wallet: FIXED_WALLET,
      chainId: 1,
    });
    expect(signTypedData.calls).toHaveLength(2);
  });

  it("re-derives when wallet changes", async () => {
    const signTypedData = mockSignTypedData();
    await deriveMaster({
      signTypedData,
      wallet: FIXED_WALLET,
      chainId: 11155111,
    });
    await deriveMaster({
      signTypedData,
      wallet: OTHER_WALLET,
      chainId: 11155111,
    });
    expect(signTypedData.calls).toHaveLength(2);
  });

  it("clearMasterCache(wallet, chainId) drops a single entry", async () => {
    const signTypedData = mockSignTypedData();
    await deriveMaster({
      signTypedData,
      wallet: FIXED_WALLET,
      chainId: 11155111,
    });
    expect(getCachedMaster(FIXED_WALLET, 11155111)).not.toBeNull();
    clearMasterCache(FIXED_WALLET, 11155111);
    expect(getCachedMaster(FIXED_WALLET, 11155111)).toBeNull();
  });

  it("clearMasterCache() drops everything", async () => {
    const signTypedData = mockSignTypedData();
    await deriveMaster({
      signTypedData,
      wallet: FIXED_WALLET,
      chainId: 11155111,
    });
    await deriveMaster({
      signTypedData,
      wallet: OTHER_WALLET,
      chainId: 1,
    });
    clearMasterCache();
    expect(getCachedMaster(FIXED_WALLET, 11155111)).toBeNull();
    expect(getCachedMaster(OTHER_WALLET, 1)).toBeNull();
  });

  it("wallet address comparison is case-insensitive", async () => {
    const signTypedData = mockSignTypedData();
    await deriveMaster({
      signTypedData,
      wallet: FIXED_WALLET,
      chainId: 11155111,
    });
    // Same address with uppercase hex digits should hit the cache.
    const upper = FIXED_WALLET.toUpperCase().replace("0X", "0x") as Address;
    await deriveMaster({
      signTypedData,
      wallet: upper,
      chainId: 11155111,
    });
    expect(signTypedData.calls).toHaveLength(1);
  });
});
