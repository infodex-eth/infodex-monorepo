/// Private-file metadata header — Node parity port of
/// `packages/frontend/src/lib/publish/file-metadata.ts` (the untrusted-input
/// `sniffContentType` helper is browser-only and not ported).
///
/// The buyer's download should restore the original file name + MIME, but the
/// name must stay PRIVATE (Arweave tags are public and permanent). A small
/// self-describing header is prepended to the AES *plaintext* before
/// `encryptPrivate`, so it lives INSIDE the encrypted `/private.enc` blob.
/// `stripFileHeader` detects + removes it on decrypt; blobs without the
/// header pass through untouched (legacy listings).
///
/// Determinism: the header is a PURE function of (name, type), so recovery
/// reproduces it byte-identically and the rebuilt `manifestId` still matches
/// the on-chain commitment.
///
/// Layout — all integers big-endian, all strings UTF-8:
///   magic[4]="IDXF" | version[1]=1 | nameLen[2] | name | typeLen[2] | type | <file bytes>

const MAGIC = Uint8Array.of(0x49, 0x44, 0x58, 0x46); // "IDXF"
const VERSION = 1;
/** Bytes before the variable-length fields: magic(4)+version(1)+nameLen(2)+typeLen(2). */
const HEADER_MIN = 9;
/** uint16 length cap for the name / type fields. */
const MAX_FIELD = 0xffff;

/** A decrypted private file plus its recovered metadata. `fileName` /
 *  `contentType` are present only when the blob carried a header. */
export interface RecoveredFile {
  readonly bytes: Uint8Array;
  readonly fileName?: string;
  readonly contentType?: string;
}

const utf8 = new TextEncoder();

/** Build the header bytes for `(fileName, contentType)`. */
function encodeFileHeader(fileName: string, contentType: string): Uint8Array {
  const name = utf8.encode(fileName);
  const type = utf8.encode(contentType);
  const out = new Uint8Array(HEADER_MIN + name.length + type.length);
  out.set(MAGIC, 0);
  out[4] = VERSION;
  out[5] = (name.length >> 8) & 0xff;
  out[6] = name.length & 0xff;
  out.set(name, 7);
  const off = 7 + name.length;
  out[off] = (type.length >> 8) & 0xff;
  out[off + 1] = type.length & 0xff;
  out.set(type, off + 2);
  return out;
}

/** Prepend the metadata header to `plaintext`. Returns `plaintext` UNCHANGED
 *  when there is no name/type to record or a field is implausibly long. */
export function prependFileHeader(
  fileName: string | undefined,
  contentType: string | undefined,
  plaintext: Uint8Array,
): Uint8Array {
  const name = fileName ?? "";
  const type = contentType ?? "";
  if (name.length === 0 && type.length === 0) return plaintext;
  if (utf8.encode(name).length > MAX_FIELD || utf8.encode(type).length > MAX_FIELD) {
    return plaintext;
  }
  const header = encodeFileHeader(name, type);
  const out = new Uint8Array(header.length + plaintext.length);
  out.set(header, 0);
  out.set(plaintext, header.length);
  return out;
}

/** Detect + strip the metadata header. Returns the original file bytes plus
 *  the recovered name/type when a valid header is present, else the blob
 *  untouched. Fail-safe: any structural or UTF-8 inconsistency is treated as
 *  "no header" rather than throwing. */
export function stripFileHeader(blob: Uint8Array): RecoveredFile {
  if (blob.length < HEADER_MIN) return { bytes: blob };
  for (let i = 0; i < MAGIC.length; i++) {
    if (blob[i] !== MAGIC[i]) return { bytes: blob };
  }
  if (blob[4] !== VERSION) return { bytes: blob };

  const nameLen = (blob[5] << 8) | blob[6];
  const nameEnd = 7 + nameLen;
  if (nameEnd + 2 > blob.length) return { bytes: blob };
  const typeLen = (blob[nameEnd] << 8) | blob[nameEnd + 1];
  const typeEnd = nameEnd + 2 + typeLen;
  if (typeEnd > blob.length) return { bytes: blob };

  let fileName: string;
  let contentType: string;
  try {
    const dec = new TextDecoder("utf-8", { fatal: true });
    fileName = dec.decode(blob.subarray(7, nameEnd));
    contentType = dec.decode(blob.subarray(nameEnd + 2, typeEnd));
  } catch {
    // Bytes matched the magic by chance but aren't valid UTF-8 → not our header.
    return { bytes: blob };
  }

  return {
    bytes: blob.slice(typeEnd),
    fileName: fileName.length > 0 ? fileName : undefined,
    contentType: contentType.length > 0 ? contentType : undefined,
  };
}
