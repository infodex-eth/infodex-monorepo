// Tests for src/lib/publish/aes.ts.
//
// Round-trip correctness, format invariants (IV prefix, length math),
// determinism (the cross-device-recovery invariant — see module header),
// integrity (tampered ciphertext / IV / tag must all reject), input
// validation, and the spec-mandated >10 MB round-trip.

import { describe, expect, it } from "vitest";
import { bytesToHex } from "viem";
import {
  AES_IV_BYTES,
  AES_KEY_BYTES,
  AES_TAG_BYTES,
  decryptPrivate,
  encryptPrivate,
  generateIv,
  generateKey,
} from "./aes";

function randomBytes(size: number): Uint8Array {
  const buf = new Uint8Array(size);
  // crypto.getRandomValues caps at 65 536 bytes per call.
  const CHUNK = 65_536;
  for (let off = 0; off < size; off += CHUNK) {
    crypto.getRandomValues(buf.subarray(off, Math.min(off + CHUNK, size)));
  }
  return buf;
}

describe("generateKey", () => {
  it("returns a 16-byte Uint8Array", () => {
    const k = generateKey();
    expect(k).toBeInstanceOf(Uint8Array);
    expect(k.length).toBe(AES_KEY_BYTES);
  });

  it("produces different output across calls", () => {
    const a = generateKey();
    const b = generateKey();
    expect(a).not.toEqual(b);
  });

  // AES-GCM is catastrophic under `(key, iv)` reuse, so the orchestrator's
  // nonce freshness derives entirely from `generateKey` / `generateIv`
  // returning distinct values per call. The pair-wise check above only
  // proves "not always equal" — this one proves "always distinct" over a
  // 10-deep window (which is what M11 surfaces per Publish click).
  it("produces 10 pairwise-distinct outputs in a row", () => {
    const keys = Array.from({ length: 10 }, () => bytesToHex(generateKey()));
    const unique = new Set(keys);
    expect(unique.size).toBe(keys.length);
  });
});

describe("generateIv", () => {
  it("returns a 12-byte Uint8Array", () => {
    const iv = generateIv();
    expect(iv).toBeInstanceOf(Uint8Array);
    expect(iv.length).toBe(AES_IV_BYTES);
  });

  it("produces different output across calls", () => {
    const a = generateIv();
    const b = generateIv();
    expect(a).not.toEqual(b);
  });

  // Same rationale as the 10-deep `generateKey` test above — GCM IV
  // reuse under the same key is catastrophic.
  it("produces 10 pairwise-distinct outputs in a row", () => {
    const ivs = Array.from({ length: 10 }, () => bytesToHex(generateIv()));
    const unique = new Set(ivs);
    expect(unique.size).toBe(ivs.length);
  });
});

describe("encryptPrivate / decryptPrivate round-trip", () => {
  it("recovers small plaintext", async () => {
    const key = generateKey();
    const iv = generateIv();
    const plaintext = new TextEncoder().encode("hello, infodex");
    const blob = await encryptPrivate({ key, iv, plaintext });
    expect(blob.length).toBe(AES_IV_BYTES + plaintext.length + AES_TAG_BYTES);
    const pt = await decryptPrivate({ key, blob });
    expect(pt).toEqual(plaintext);
  });

  it("recovers empty plaintext", async () => {
    const key = generateKey();
    const iv = generateIv();
    const plaintext = new Uint8Array(0);
    const blob = await encryptPrivate({ key, iv, plaintext });
    expect(blob.length).toBe(AES_IV_BYTES + AES_TAG_BYTES);
    const pt = await decryptPrivate({ key, blob });
    expect(pt.length).toBe(0);
  });

  it("recovers a >10 MB random Uint8Array", async () => {
    const key = generateKey();
    const iv = generateIv();
    const SIZE = 11 * 1024 * 1024; // 11 MB > 10 MB per spec
    const plaintext = randomBytes(SIZE);

    const blob = await encryptPrivate({ key, iv, plaintext });
    expect(blob.length).toBe(AES_IV_BYTES + SIZE + AES_TAG_BYTES);

    const pt = await decryptPrivate({ key, blob });
    expect(pt.length).toBe(SIZE);

    const [a, b] = await Promise.all([
      crypto.subtle.digest("SHA-256", pt as BufferSource),
      crypto.subtle.digest("SHA-256", plaintext as BufferSource),
    ]);
    expect(bytesToHex(new Uint8Array(a))).toBe(bytesToHex(new Uint8Array(b)));
  }, 60_000);

  it("recovers binary plaintext with all byte values", async () => {
    const key = generateKey();
    const iv = generateIv();
    const plaintext = new Uint8Array(256);
    for (let i = 0; i < 256; i++) plaintext[i] = i;
    const blob = await encryptPrivate({ key, iv, plaintext });
    const pt = await decryptPrivate({ key, blob });
    expect(pt).toEqual(plaintext);
  });
});

describe("blob format", () => {
  it("prepends the supplied IV verbatim", async () => {
    const key = generateKey();
    const iv = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const blob = await encryptPrivate({
      key,
      iv,
      plaintext: new TextEncoder().encode("x"),
    });
    expect(blob.subarray(0, AES_IV_BYTES)).toEqual(iv);
  });

  it("decryptPrivate uses the prefix IV automatically", async () => {
    const key = generateKey();
    const iv = generateIv();
    const plaintext = new TextEncoder().encode("auto-IV parse");
    const blob = await encryptPrivate({ key, iv, plaintext });
    // No IV argument — decryptPrivate slices it off blob[0..12].
    const pt = await decryptPrivate({ key, blob });
    expect(pt).toEqual(plaintext);
  });

  it("ciphertext+tag length equals plaintext length + 16", async () => {
    const key = generateKey();
    const iv = generateIv();
    const plaintext = new Uint8Array(1234);
    const blob = await encryptPrivate({ key, iv, plaintext });
    const ctTag = blob.subarray(AES_IV_BYTES);
    expect(ctTag.length).toBe(plaintext.length + AES_TAG_BYTES);
  });
});

describe("determinism (cross-device recovery invariant)", () => {
  // Re-encrypting the same (key, iv, plaintext) MUST produce byte-identical
  // output so that the recovery flow (M15) can re-derive the original
  // `private.enc` bytes — and therefore the same ANS-104 data-item ID and
  // `manifestId` — from just the recovered AES key plus the on-chain IV.
  it("is byte-deterministic for a fixed (key, iv, plaintext)", async () => {
    const key = new Uint8Array(AES_KEY_BYTES);
    for (let i = 0; i < AES_KEY_BYTES; i++) key[i] = i + 1;
    const iv = new Uint8Array(AES_IV_BYTES);
    for (let i = 0; i < AES_IV_BYTES; i++) iv[i] = 0xa0 + i;
    const plaintext = new TextEncoder().encode("InfoDEX deterministic check");

    const a = await encryptPrivate({ key, iv, plaintext });
    const b = await encryptPrivate({ key, iv, plaintext });
    expect(a).toEqual(b);
  });
});

describe("integrity / negative tests", () => {
  it("decryption fails with wrong key", async () => {
    const key = generateKey();
    const wrongKey = generateKey();
    const iv = generateIv();
    const blob = await encryptPrivate({
      key,
      iv,
      plaintext: new TextEncoder().encode("secret"),
    });
    await expect(decryptPrivate({ key: wrongKey, blob })).rejects.toBeDefined();
  });

  it("decryption fails when ciphertext is tampered", async () => {
    const key = generateKey();
    const iv = generateIv();
    const blob = await encryptPrivate({
      key,
      iv,
      plaintext: new TextEncoder().encode("secret"),
    });
    // Flip a bit inside the ciphertext region (after IV, before tag).
    blob[AES_IV_BYTES + 1] ^= 0x01;
    await expect(decryptPrivate({ key, blob })).rejects.toBeDefined();
  });

  it("decryption fails when IV prefix is tampered", async () => {
    const key = generateKey();
    const iv = generateIv();
    const blob = await encryptPrivate({
      key,
      iv,
      plaintext: new TextEncoder().encode("secret"),
    });
    blob[0] ^= 0x01;
    await expect(decryptPrivate({ key, blob })).rejects.toBeDefined();
  });

  it("decryption fails when GCM tag is tampered", async () => {
    const key = generateKey();
    const iv = generateIv();
    const blob = await encryptPrivate({
      key,
      iv,
      plaintext: new TextEncoder().encode("secret"),
    });
    blob[blob.length - 1] ^= 0x01;
    await expect(decryptPrivate({ key, blob })).rejects.toBeDefined();
  });
});

describe("input validation", () => {
  it("encryptPrivate rejects a key that isn't 16 bytes", async () => {
    await expect(
      encryptPrivate({
        key: new Uint8Array(15),
        iv: generateIv(),
        plaintext: new Uint8Array([1]),
      })
    ).rejects.toThrow(/16 bytes/);
    await expect(
      encryptPrivate({
        key: new Uint8Array(32),
        iv: generateIv(),
        plaintext: new Uint8Array([1]),
      })
    ).rejects.toThrow(/16 bytes/);
  });

  it("encryptPrivate rejects an IV that isn't 12 bytes", async () => {
    await expect(
      encryptPrivate({
        key: generateKey(),
        iv: new Uint8Array(11),
        plaintext: new Uint8Array([1]),
      })
    ).rejects.toThrow(/12 bytes/);
    await expect(
      encryptPrivate({
        key: generateKey(),
        iv: new Uint8Array(16),
        plaintext: new Uint8Array([1]),
      })
    ).rejects.toThrow(/12 bytes/);
  });

  it("decryptPrivate rejects a blob shorter than IV+tag", async () => {
    await expect(
      decryptPrivate({ key: generateKey(), blob: new Uint8Array(AES_IV_BYTES + AES_TAG_BYTES - 1) })
    ).rejects.toThrow(/too short/);
  });

  it("decryptPrivate rejects a wrong-sized key", async () => {
    // Construct a real blob first, then attempt decrypt with a bad key length.
    const key = generateKey();
    const iv = generateIv();
    const blob = await encryptPrivate({ key, iv, plaintext: new Uint8Array([1, 2, 3]) });
    await expect(decryptPrivate({ key: new Uint8Array(15), blob })).rejects.toThrow(/16 bytes/);
  });
});
