// Burner key + signer.
//
// Given the master from `master-key.ts`, derive a secp256k1 private key
// (HKDF info="burner-v1", 32 bytes), wrap it in a viem `LocalAccount` for
// on-chain transactions, and expose an ANS-104-compatible `EthereumSigner`
// adapter for Turbo uploads in later milestones. The adapter is shaped
// to match `@dha-team/arbundles`'s `EthereumSigner` surface so M7/M8 can
// hand it to the Turbo SDK / ANS-104 bundler without further glue.
//
// Determinism: RFC 6979 (the default in `@noble/secp256k1`) guarantees
// that signing the same message with the same key yields byte-identical
// signatures across runs and across devices — the property that makes
// ANS-104 data-item IDs (and therefore `manifestId`) reproducible on a
// fresh device during cross-device recovery.

import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import * as secp from "@noble/secp256k1";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { bytesToHex, type Hex } from "viem";

// Wire sync hashes into noble/secp256k1 v3 so `sign()` (sync) works in
// case any consumer needs it. `signAsync` would use WebCrypto, but
// happy-dom / Node may not always expose it; sync is safe everywhere.
// Idempotent — calling at import-time once is fine.
secp.hashes.sha256 = sha256;
secp.hashes.hmacSha256 = (key, msg) => hmac(sha256, key, msg);

/** HKDF parameters for burner key. */
export const BURNER_HKDF_INFO = new TextEncoder().encode("burner-v1");
export const BURNER_KEY_LENGTH = 32;

/** ANS-104 EthereumSigner shape. Matches `@dha-team/arbundles`'s
 *  `EthereumSigner` so it can be swapped in directly when that
 *  package is wired in M8. We keep the surface here so M1 stays free
 *  of any arbundles dependency. */
export interface BurnerEthereumSigner {
  /** Uncompressed 65-byte secp256k1 public key (0x04-prefixed). */
  readonly publicKey: Uint8Array;
  /** ANS-104 signature-type marker for Ethereum. */
  readonly signatureType: 3;
  /** Length in bytes of an Ethereum signature (r||s||v). */
  readonly signatureLength: 65;
  /** Length in bytes of the owner field (uncompressed pubkey). */
  readonly ownerLength: 65;
  /**
   * Sign an arbitrary byte string using the EIP-191 "Ethereum Signed
   * Message" envelope — the exact shape `ethers.Wallet.signMessage`
   * (and therefore arbundles' `EthereumSigner`) produces. Returns a
   * 65-byte `r || s || v` Uint8Array where `v = recovery + 27`.
   * Deterministic by RFC 6979.
   */
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export interface Burner {
  /** 32-byte private key. */
  readonly privateKey: Uint8Array;
  /** 0x-prefixed hex of the private key. */
  readonly privateKeyHex: Hex;
  /** 65-byte uncompressed secp256k1 public key (0x04 prefix included). */
  readonly publicKey: Uint8Array;
  /** Ethereum address (0x-prefixed, EIP-55 checksummed by viem). */
  readonly address: `0x${string}`;
  /** viem `LocalAccount` for signing on-chain transactions. */
  readonly account: PrivateKeyAccount;
  /** ANS-104 `EthereumSigner` adapter for Turbo / arbundles in M7/M8. */
  readonly ethereumSigner: BurnerEthereumSigner;
}

/** Derive the burner private key from the master using HKDF-Expand. */
export function deriveBurnerPrivateKey(master: Uint8Array): Uint8Array {
  return hkdf(sha256, master, undefined, BURNER_HKDF_INFO, BURNER_KEY_LENGTH);
}

/** Build an EIP-191 "Ethereum Signed Message" digest. */
function eip191Digest(message: Uint8Array): Uint8Array {
  const prefix = `\x19Ethereum Signed Message:\n${message.length}`;
  const prefixBytes = new TextEncoder().encode(prefix);
  const buf = new Uint8Array(prefixBytes.length + message.length);
  buf.set(prefixBytes, 0);
  buf.set(message, prefixBytes.length);
  return keccak_256(buf);
}

/** Sign an arbitrary byte string EIP-191 style, returning 65-byte r||s||v.
 *  Deterministic (RFC 6979). Exported as a primitive so callers that need
 *  the raw byte signing path (without going through the BurnerEthereumSigner
 *  shape) can use it directly. */
export function signEip191(privKey: Uint8Array, message: Uint8Array): Uint8Array {
  const digest = eip191Digest(message);
  // `prehash: false` -> sign the digest as-is. `format: 'recovered'` ->
  // 65 bytes laid out as [recovery, r(32), s(32)] per @noble/secp256k1 v3.
  // Repack into Ethereum's [r(32), s(32), v(1)] with v = recovery + 27.
  const sigBytes = secp.sign(digest, privKey, {
    prehash: false,
    format: "recovered",
  });
  if (sigBytes.length !== 65) {
    throw new Error(`signEip191: expected 65-byte recovered signature, got ${sigBytes.length}`);
  }
  const out = new Uint8Array(65);
  out.set(sigBytes.subarray(1, 65), 0); // r || s
  out[64] = sigBytes[0] + 27; // v = recovery + 27
  return out;
}

/** Derive the full Burner bundle from a master. */
export function deriveBurner(master: Uint8Array): Burner {
  const privateKey = deriveBurnerPrivateKey(master);
  const privateKeyHex = bytesToHex(privateKey);
  const publicKey = secp.getPublicKey(privateKey, false); // 65 bytes uncompressed
  const account = privateKeyToAccount(privateKeyHex);
  const address = account.address;

  const ethereumSigner: BurnerEthereumSigner = {
    publicKey,
    signatureType: 3,
    signatureLength: 65,
    ownerLength: 65,
    async sign(message) {
      return signEip191(privateKey, message);
    },
  };

  return {
    privateKey,
    privateKeyHex,
    publicKey,
    address,
    account,
    ethereumSigner,
  };
}
