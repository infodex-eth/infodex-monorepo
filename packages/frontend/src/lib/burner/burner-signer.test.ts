// Tests for src/lib/burner/burner-signer.ts
//
// Covers HKDF determinism for the burner key, RFC 6979 determinism for
// the EIP-191 signing path, and the structural integrity of the
// `BurnerEthereumSigner` adapter that M7/M8 will hand to Turbo /
// arbundles.

import { describe, expect, it } from "vitest";
import {
  bytesToHex,
  hexToBytes,
  recoverMessageAddress,
  type Hex,
} from "viem";
import {
  BURNER_HKDF_INFO,
  BURNER_KEY_LENGTH,
  deriveBurner,
  deriveBurnerPrivateKey,
  signEip191,
} from "./burner-signer";

const FIXED_MASTER = hexToBytes(
  ("0x" + "ab".repeat(32)) as Hex, // 32-byte deterministic master
);
const OTHER_MASTER = hexToBytes(("0x" + "cd".repeat(32)) as Hex);

describe("HKDF parameters", () => {
  it("uses info='burner-v1' and 32-byte output", () => {
    expect(new TextDecoder().decode(BURNER_HKDF_INFO)).toBe("burner-v1");
    expect(BURNER_KEY_LENGTH).toBe(32);
  });
});

describe("deriveBurnerPrivateKey", () => {
  it("is deterministic for the same master", () => {
    const a = deriveBurnerPrivateKey(FIXED_MASTER);
    const b = deriveBurnerPrivateKey(FIXED_MASTER);
    expect(bytesToHex(a)).toBe(bytesToHex(b));
    expect(a.length).toBe(32);
  });

  it("produces different keys for different masters", () => {
    const a = deriveBurnerPrivateKey(FIXED_MASTER);
    const b = deriveBurnerPrivateKey(OTHER_MASTER);
    expect(bytesToHex(a)).not.toBe(bytesToHex(b));
  });

  it("matches a known HKDF vector for a fixed master", () => {
    // Frozen vector. Changing this invalidates every existing burner.
    const out = deriveBurnerPrivateKey(FIXED_MASTER);
    expect(bytesToHex(out)).toBe(
      "0x4f96e4bde6e17162ad6d9fc9b96fa5ce81a838479eabb38bcf4c6fb56e45c43f",
    );
  });
});

describe("deriveBurner", () => {
  it("produces a viem PrivateKeyAccount with a checksummed address", () => {
    const burner = deriveBurner(FIXED_MASTER);
    expect(burner.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(burner.account.address).toBe(burner.address);
  });

  it("is fully deterministic across calls", () => {
    const a = deriveBurner(FIXED_MASTER);
    const b = deriveBurner(FIXED_MASTER);
    expect(a.address).toBe(b.address);
    expect(bytesToHex(a.privateKey)).toBe(bytesToHex(b.privateKey));
    expect(bytesToHex(a.publicKey)).toBe(bytesToHex(b.publicKey));
    expect(a.publicKey.length).toBe(65);
    expect(a.publicKey[0]).toBe(0x04); // uncompressed marker
  });

  it("exposes an ANS-104-shaped EthereumSigner", () => {
    const burner = deriveBurner(FIXED_MASTER);
    expect(burner.ethereumSigner.signatureType).toBe(3);
    expect(burner.ethereumSigner.signatureLength).toBe(65);
    expect(burner.ethereumSigner.ownerLength).toBe(65);
    expect(burner.ethereumSigner.publicKey).toEqual(burner.publicKey);
  });
});

describe("signEip191 / EthereumSigner.sign — RFC 6979 determinism", () => {
  it("produces identical signatures for the same (key, message)", () => {
    const burner = deriveBurner(FIXED_MASTER);
    const msg = new TextEncoder().encode("hello infodex");
    const a = signEip191(burner.privateKey, msg);
    const b = signEip191(burner.privateKey, msg);
    expect(bytesToHex(a)).toBe(bytesToHex(b));
    expect(a.length).toBe(65);
  });

  it("EthereumSigner.sign is deterministic and matches signEip191", async () => {
    const burner = deriveBurner(FIXED_MASTER);
    const msg = new Uint8Array([1, 2, 3, 4, 5]);
    const viaPrim = signEip191(burner.privateKey, msg);
    const viaSigner = await burner.ethereumSigner.sign(msg);
    expect(bytesToHex(viaSigner)).toBe(bytesToHex(viaPrim));
    const again = await burner.ethereumSigner.sign(msg);
    expect(bytesToHex(again)).toBe(bytesToHex(viaSigner));
  });

  it("signatures are recoverable to the burner address (EIP-191 envelope)", async () => {
    const burner = deriveBurner(FIXED_MASTER);
    const message = new TextEncoder().encode("recoverable");
    const sig = await burner.ethereumSigner.sign(message);
    // viem's recoverMessageAddress wraps the EIP-191 envelope identically
    // to ethers' signMessage, which our signEip191 mirrors.
    const recovered = await recoverMessageAddress({
      message: { raw: message },
      signature: bytesToHex(sig),
    });
    expect(recovered.toLowerCase()).toBe(burner.address.toLowerCase());
  });

  it("produces different signatures for different messages", () => {
    const burner = deriveBurner(FIXED_MASTER);
    const a = signEip191(burner.privateKey, new Uint8Array([1]));
    const b = signEip191(burner.privateKey, new Uint8Array([2]));
    expect(bytesToHex(a)).not.toBe(bytesToHex(b));
  });

  it("v byte is one of 27 or 28 (Ethereum convention)", () => {
    const burner = deriveBurner(FIXED_MASTER);
    // Exercise several messages to hit both recovery bits.
    const vs = new Set<number>();
    for (let i = 0; i < 16; i++) {
      const msg = new Uint8Array([i]);
      const sig = signEip191(burner.privateKey, msg);
      vs.add(sig[64]);
    }
    for (const v of vs) {
      expect(v === 27 || v === 28).toBe(true);
    }
  });
});
