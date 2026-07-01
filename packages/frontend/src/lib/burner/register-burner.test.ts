// Tests for src/lib/burner/register-burner.ts
//
// Asserts the burner can produce a `RegisterBurner({wallet})` EIP-712
// signature that the on-chain `BurnerRegistry` will accept — i.e. that
// `recoverTypedDataAddress` over the same domain and message yields the
// burner address — and that the signature is bound to the four inputs
// (wallet, registry address, chain id, signer) the registry binds it to.
// Each negative test mirrors a revert path in `BurnerRegistry.sol`:
//   - wrong wallet      → recovers, but to a digest the registry will not
//                         match against `msg.sender`
//   - wrong registry    → domain separator differs, recovers wrong addr
//   - wrong chainId     → cross-chain replay defence, recovers wrong addr
//   - different burner  → recovered signer ≠ expected burner
// And one positive determinism check (RFC 6979) — the M11 orchestrator
// resume path leans on this to skip re-signing after a crash.

import { describe, expect, it } from "vitest";
import {
  hexToBytes,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from "viem";

import { deriveBurner } from "./burner-signer";
import {
  REGISTER_BURNER_DOMAIN_NAME,
  REGISTER_BURNER_DOMAIN_VERSION,
  REGISTER_BURNER_PRIMARY_TYPE,
  REGISTER_BURNER_TYPES,
  signRegisterBurner,
} from "./register-burner";

const FIXED_MASTER = hexToBytes(("0x" + "ab".repeat(32)) as Hex);
const OTHER_MASTER = hexToBytes(("0x" + "cd".repeat(32)) as Hex);

const WALLET: Address = "0x1111111111111111111111111111111111111111";
const OTHER_WALLET: Address = "0x2222222222222222222222222222222222222222";
const REGISTRY: Address = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_REGISTRY: Address = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const CHAIN_ID = 11155111;

describe("REGISTER_BURNER_* constants", () => {
  // The on-chain `EIP712("infodex-BurnerRegistry", "1")` constructor is the
  // authoritative source; if the constants here drift, every sig produced
  // off-chain becomes unredeemable. Frozen here so a stray edit breaks the
  // test rather than silently locks users out.
  it("match the on-chain domain shape", () => {
    expect(REGISTER_BURNER_DOMAIN_NAME).toBe("infodex-BurnerRegistry");
    expect(REGISTER_BURNER_DOMAIN_VERSION).toBe("1");
    expect(REGISTER_BURNER_PRIMARY_TYPE).toBe("RegisterBurner");
    expect(REGISTER_BURNER_TYPES).toEqual({
      RegisterBurner: [{ name: "wallet", type: "address" }],
    });
  });
});

describe("signRegisterBurner — positive path", () => {
  it("produces a 65-byte hex signature recoverable to the burner", async () => {
    const burner = deriveBurner(FIXED_MASTER);
    const sig = await signRegisterBurner({
      burner,
      wallet: WALLET,
      registryAddress: REGISTRY,
      chainId: CHAIN_ID,
    });

    expect(sig).toMatch(/^0x[0-9a-fA-F]{130}$/); // 0x + 65 bytes hex

    const recovered = await recoverTypedDataAddress({
      domain: {
        name: REGISTER_BURNER_DOMAIN_NAME,
        version: REGISTER_BURNER_DOMAIN_VERSION,
        chainId: CHAIN_ID,
        verifyingContract: REGISTRY,
      },
      types: REGISTER_BURNER_TYPES,
      primaryType: REGISTER_BURNER_PRIMARY_TYPE,
      message: { wallet: WALLET },
      signature: sig,
    });
    expect(recovered.toLowerCase()).toBe(burner.address.toLowerCase());
  });

  it("is deterministic across calls (RFC 6979)", async () => {
    // The M11 resume-after-crash path relies on this: persisting the sig
    // to IDB is safe because re-signing on a fresh device with the same
    // (burner, wallet, registry, chainId) would byte-match anyway.
    const burner = deriveBurner(FIXED_MASTER);
    const a = await signRegisterBurner({
      burner,
      wallet: WALLET,
      registryAddress: REGISTRY,
      chainId: CHAIN_ID,
    });
    const b = await signRegisterBurner({
      burner,
      wallet: WALLET,
      registryAddress: REGISTRY,
      chainId: CHAIN_ID,
    });
    expect(a).toBe(b);
  });
});

describe("signRegisterBurner — domain binding (negative)", () => {
  it("sig over wallet A does not recover to burner when verified against wallet B", async () => {
    const burner = deriveBurner(FIXED_MASTER);
    const sig = await signRegisterBurner({
      burner,
      wallet: WALLET,
      registryAddress: REGISTRY,
      chainId: CHAIN_ID,
    });

    const recovered = await recoverTypedDataAddress({
      domain: {
        name: REGISTER_BURNER_DOMAIN_NAME,
        version: REGISTER_BURNER_DOMAIN_VERSION,
        chainId: CHAIN_ID,
        verifyingContract: REGISTRY,
      },
      types: REGISTER_BURNER_TYPES,
      primaryType: REGISTER_BURNER_PRIMARY_TYPE,
      message: { wallet: OTHER_WALLET },
      signature: sig,
    });
    // Mirrors the on-chain check: registry recovers over `msg.sender`,
    // not the original signed wallet. If `msg.sender = OTHER_WALLET`, the
    // recovered address is no longer `burner` and `InvalidBurnerSignature`
    // fires.
    expect(recovered.toLowerCase()).not.toBe(burner.address.toLowerCase());
  });

  it("sig for registry A does not recover to burner when verified against registry B", async () => {
    const burner = deriveBurner(FIXED_MASTER);
    const sig = await signRegisterBurner({
      burner,
      wallet: WALLET,
      registryAddress: REGISTRY,
      chainId: CHAIN_ID,
    });

    const recovered = await recoverTypedDataAddress({
      domain: {
        name: REGISTER_BURNER_DOMAIN_NAME,
        version: REGISTER_BURNER_DOMAIN_VERSION,
        chainId: CHAIN_ID,
        verifyingContract: OTHER_REGISTRY,
      },
      types: REGISTER_BURNER_TYPES,
      primaryType: REGISTER_BURNER_PRIMARY_TYPE,
      message: { wallet: WALLET },
      signature: sig,
    });
    expect(recovered.toLowerCase()).not.toBe(burner.address.toLowerCase());
  });

  it("sig for chainId A does not recover to burner when verified against chainId B", async () => {
    const burner = deriveBurner(FIXED_MASTER);
    const sig = await signRegisterBurner({
      burner,
      wallet: WALLET,
      registryAddress: REGISTRY,
      chainId: CHAIN_ID,
    });

    const recovered = await recoverTypedDataAddress({
      domain: {
        name: REGISTER_BURNER_DOMAIN_NAME,
        version: REGISTER_BURNER_DOMAIN_VERSION,
        chainId: 1, // Ethereum mainnet — different chain
        verifyingContract: REGISTRY,
      },
      types: REGISTER_BURNER_TYPES,
      primaryType: REGISTER_BURNER_PRIMARY_TYPE,
      message: { wallet: WALLET },
      signature: sig,
    });
    expect(recovered.toLowerCase()).not.toBe(burner.address.toLowerCase());
  });

  it("a different burner's sig does not recover to the expected burner", async () => {
    const burner = deriveBurner(FIXED_MASTER);
    const otherBurner = deriveBurner(OTHER_MASTER);
    expect(burner.address).not.toBe(otherBurner.address);

    const sig = await signRegisterBurner({
      burner: otherBurner,
      wallet: WALLET,
      registryAddress: REGISTRY,
      chainId: CHAIN_ID,
    });

    const recovered = await recoverTypedDataAddress({
      domain: {
        name: REGISTER_BURNER_DOMAIN_NAME,
        version: REGISTER_BURNER_DOMAIN_VERSION,
        chainId: CHAIN_ID,
        verifyingContract: REGISTRY,
      },
      types: REGISTER_BURNER_TYPES,
      primaryType: REGISTER_BURNER_PRIMARY_TYPE,
      message: { wallet: WALLET },
      signature: sig,
    });
    // Mirrors front-run failure mode #1 from the remediation plan: an
    // attacker without the burner key can broadcast `fundAndRegister(B,
    // attackerSig)` but `attackerSig` recovers to attackerBurner, not B,
    // and the on-chain check rejects.
    expect(recovered.toLowerCase()).toBe(otherBurner.address.toLowerCase());
    expect(recovered.toLowerCase()).not.toBe(burner.address.toLowerCase());
  });
});
