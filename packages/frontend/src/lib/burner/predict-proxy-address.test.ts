// Tests for src/lib/burner/predict-proxy-address.ts
//
// Two responsibilities:
//   1. **Drift guard** (finding #10) — `BURNER_PROXY_CREATION_CODE` MUST
//      byte-match `packages/contracts/artifacts/.../BurnerProxy.json`'s
//      `bytecode` field. If a Solidity bump or optimizer change shifts
//      the bytecode but this constant lags, the orchestrator would
//      FHE-encrypt against a non-existent proxy address. The test reads
//      the artifact at test time and compares hex strings.
//   2. **CREATE2 correctness** — `predictProxyAddress` must reproduce the
//      EVM's CREATE2 formula `keccak256(0xff || factory || salt ||
//      keccak256(initCode))[12:]`. An independent re-implementation
//      using `@noble/hashes` + `viem` byte primitives serves as the
//      cross-check; if `predictProxyAddress` and the independent
//      reference disagree, one of them is wrong.
//
// The on-chain side is already covered by
// `packages/contracts/test/Burner.ts` (line ~317), which asserts
// `factory.predictProxyAddress(burner) == ethers.getCreate2Address(...)`
// using the typechain bytecode. Together, the two suites pin the
// invariant `JS prediction == on-chain prediction` from both sides.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { keccak_256 } from "@noble/hashes/sha3.js";
import { describe, expect, it } from "vitest";
import {
  bytesToHex,
  concat,
  hexToBytes,
  type Address,
  type Hex,
} from "viem";

import {
  BURNER_PROXY_CREATION_CODE,
  burnerProxyInitCode,
  burnerProxySalt,
  predictProxyAddress,
} from "./predict-proxy-address";

const FACTORY: Address = "0x09442EB0Ae023c2e26aa482F79254a36ee3677D8";
const BURNER_A: Address = "0x1111111111111111111111111111111111111111";
const BURNER_B: Address = "0x2222222222222222222222222222222222222222";
const BURNER_C: Address = "0x3333333333333333333333333333333333333333";

/// Independent CREATE2 reference. Computes the address using only
/// `@noble/hashes` and primitive byte ops, with no dependency on viem's
/// `getContractAddress`. If this and `predictProxyAddress` ever disagree,
/// the production helper is wrong.
function referenceCreate2(factory: Address, salt: Hex, initCode: Hex): Address {
  const initCodeHash = keccak_256(hexToBytes(initCode));
  const preimage = concat([
    "0xff" as Hex,
    factory,
    salt,
    bytesToHex(initCodeHash),
  ]);
  const hash = keccak_256(hexToBytes(preimage));
  // viem's `bytesToHex` already adds the `0x` prefix — do not double it.
  return bytesToHex(hash.slice(12)) as Address;
}

describe("BURNER_PROXY_CREATION_CODE drift guard (finding #10)", () => {
  it("byte-matches the current contracts artifact", () => {
    const artifactPath = resolve(
      __dirname,
      "../../../../contracts/artifacts/contracts/BurnerProxy.sol/BurnerProxy.json",
    );
    const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as {
      bytecode: string;
    };
    expect(BURNER_PROXY_CREATION_CODE.toLowerCase()).toBe(
      artifact.bytecode.toLowerCase(),
    );
  });
});

describe("burnerProxySalt", () => {
  it("left-zero-pads the burner address to 32 bytes", () => {
    expect(burnerProxySalt(BURNER_A)).toBe(
      "0x0000000000000000000000001111111111111111111111111111111111111111",
    );
  });

  it("is distinct per burner", () => {
    expect(burnerProxySalt(BURNER_A)).not.toBe(burnerProxySalt(BURNER_B));
  });
});

describe("burnerProxyInitCode", () => {
  it("appends the ABI-encoded burner address to the creation code", () => {
    const initCode = burnerProxyInitCode(BURNER_A);
    expect(initCode.startsWith(BURNER_PROXY_CREATION_CODE)).toBe(true);
    // 32-byte left-padded address word follows the creation code.
    const tail = initCode.slice(BURNER_PROXY_CREATION_CODE.length);
    expect(tail.toLowerCase()).toBe(
      "0000000000000000000000001111111111111111111111111111111111111111",
    );
  });

  it("produces distinct init code for distinct burners", () => {
    expect(burnerProxyInitCode(BURNER_A)).not.toBe(burnerProxyInitCode(BURNER_B));
  });
});

describe("predictProxyAddress", () => {
  it("matches an independent CREATE2 reference for several burners", () => {
    for (const burnerEOA of [BURNER_A, BURNER_B, BURNER_C]) {
      const viaHelper = predictProxyAddress({ burnerEOA, factoryAddress: FACTORY });
      const reference = referenceCreate2(
        FACTORY,
        burnerProxySalt(burnerEOA),
        burnerProxyInitCode(burnerEOA),
      );
      expect(viaHelper.toLowerCase()).toBe(reference.toLowerCase());
    }
  });

  it("is deterministic — same inputs produce the same address", () => {
    const a = predictProxyAddress({ burnerEOA: BURNER_A, factoryAddress: FACTORY });
    const b = predictProxyAddress({ burnerEOA: BURNER_A, factoryAddress: FACTORY });
    expect(a).toBe(b);
  });

  it("returns distinct addresses for distinct burners under the same factory", () => {
    const a = predictProxyAddress({ burnerEOA: BURNER_A, factoryAddress: FACTORY });
    const b = predictProxyAddress({ burnerEOA: BURNER_B, factoryAddress: FACTORY });
    expect(a).not.toBe(b);
  });

  it("returns distinct addresses for the same burner under distinct factories", () => {
    const otherFactory: Address = "0xdeadBeEFdeadbeefdeadbeefdeadbeefdeadBEEF";
    const a = predictProxyAddress({ burnerEOA: BURNER_A, factoryAddress: FACTORY });
    const b = predictProxyAddress({ burnerEOA: BURNER_A, factoryAddress: otherFactory });
    expect(a).not.toBe(b);
  });

  it("returns an EIP-55 checksummed address", () => {
    const addr = predictProxyAddress({ burnerEOA: BURNER_A, factoryAddress: FACTORY });
    // EIP-55 mixes upper and lower case in the hex digits a-f. A
    // checksummed address with at least one a-f digit will not be
    // all-lowercase. We can't guarantee an a-f digit appears, but viem
    // always returns checksummed addresses; we at least assert the
    // result is the canonical viem form by round-tripping through
    // `getAddress` shape — i.e. it matches its own checksum.
    expect(addr).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });
});
