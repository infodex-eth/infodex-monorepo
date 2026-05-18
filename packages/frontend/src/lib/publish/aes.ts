// AES-128-GCM file encryption for the publisher's private counterpart.
//
// Per the spec (`docs/listing-creation-flow.md`), each listing's private
// file is encrypted client-side with a fresh 16-byte AES key and 12-byte
// IV. The AES key is FHE-encrypted into the on-chain handle; the IV is
// committed on-chain in plaintext (GCM IVs only need uniqueness per key,
// not secrecy). The blob format below is self-contained — IV prepended —
// so `/private.enc` can be uploaded to Arweave as-is and the recovery
// flow can `decryptPrivate` against an opaque blob plus the recovered
// AES key.
//
// AES-GCM with a fixed `(key, iv, plaintext)` is byte-deterministic, which
// is the property the cross-device recovery flow (M15) leans on: re-running
// `encryptPrivate` with the recovered AES key and on-chain IV reproduces
// the original `private.enc` bytes and therefore the same ANS-104 data-item
// ID and `manifestId`. The "is deterministic" test guards this invariant.
//
// Pure WebCrypto, no external deps.
//
// Output format: `12-byte IV ‖ ciphertext ‖ 16-byte GCM tag`.

export const AES_KEY_BYTES = 16; // AES-128
export const AES_IV_BYTES = 12; // GCM standard
export const AES_TAG_BITS = 128;
export const AES_TAG_BYTES = AES_TAG_BITS / 8;

/** 16 cryptographically-random bytes for use as an AES-128 key. */
export function generateKey(): Uint8Array {
  const key = new Uint8Array(AES_KEY_BYTES);
  crypto.getRandomValues(key);
  return key;
}

/** 12 cryptographically-random bytes for use as a fresh GCM IV. */
export function generateIv(): Uint8Array {
  const iv = new Uint8Array(AES_IV_BYTES);
  crypto.getRandomValues(iv);
  return iv;
}

async function importAesKey(rawKey: Uint8Array): Promise<CryptoKey> {
  if (rawKey.length !== AES_KEY_BYTES) {
    throw new Error(`AES key must be ${AES_KEY_BYTES} bytes, got ${rawKey.length}`);
  }
  // WebCrypto's typed signatures want `BufferSource` (ArrayBuffer-backed),
  // not the looser `Uint8Array<ArrayBufferLike>` that could be SharedArrayBuffer.
  // The runtime accepts both; the casts only convince the type checker.
  return crypto.subtle.importKey("raw", rawKey as BufferSource, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/** Encrypt `plaintext` under `(key, iv)` and return `iv ‖ ciphertext+tag`.
 *  `iv` must be exactly 12 bytes; reusing one with the same key breaks GCM. */
export async function encryptPrivate({
  key,
  iv,
  plaintext,
}: {
  key: Uint8Array;
  iv: Uint8Array;
  plaintext: Uint8Array;
}): Promise<Uint8Array> {
  if (iv.length !== AES_IV_BYTES) {
    throw new Error(`AES-GCM IV must be ${AES_IV_BYTES} bytes, got ${iv.length}`);
  }
  const cryptoKey = await importAesKey(key);
  const ctTag = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource, tagLength: AES_TAG_BITS },
      cryptoKey,
      plaintext as BufferSource
    )
  );
  const out = new Uint8Array(AES_IV_BYTES + ctTag.length);
  out.set(iv, 0);
  out.set(ctTag, AES_IV_BYTES);
  return out;
}

/** Decrypt a blob produced by `encryptPrivate`. Reads the 12-byte IV
 *  prefix automatically; rejects if the GCM tag does not validate. */
export async function decryptPrivate({
  key,
  blob,
}: {
  key: Uint8Array;
  blob: Uint8Array;
}): Promise<Uint8Array> {
  if (blob.length < AES_IV_BYTES + AES_TAG_BYTES) {
    throw new Error(
      `AES-GCM blob too short: need at least ${AES_IV_BYTES + AES_TAG_BYTES} bytes, got ${blob.length}`
    );
  }
  const iv = blob.subarray(0, AES_IV_BYTES);
  const ctTag = blob.subarray(AES_IV_BYTES);
  const cryptoKey = await importAesKey(key);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, tagLength: AES_TAG_BITS },
      cryptoKey,
      ctTag as BufferSource
    )
  );
}
