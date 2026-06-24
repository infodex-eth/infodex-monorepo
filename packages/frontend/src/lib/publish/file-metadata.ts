// Private-file metadata header (M25.1).
//
// The buyer's download should restore the original file name + extension, and a
// binary file should download with the right MIME type. But the name must stay
// PRIVATE: Arweave tags are public and permanent, so the name can't travel as a
// tag. Instead a small self-describing header is prepended to the AES *plaintext*
// before `encryptPrivate`, so it lives INSIDE the encrypted `/private.enc` blob —
// confidential from everyone but an authorized buyer (and, per the v1 disclosure,
// the platform jurors). `stripFileHeader` detects + removes it on decrypt.
//
// Backward compatible: listings published before this header carry none.
// `stripFileHeader` leaves such a blob untouched (no name/type), and the caller
// falls back to a magic-byte `sniffContentType`.
//
// Determinism (M15): the header is a PURE function of (name, type), so the
// cross-device recovery flow reproduces it byte-identically and the rebuilt
// `manifestId` still matches the on-chain commitment (`recover-listing.ts`).
//
// Layout — all integers big-endian, all strings UTF-8:
//   magic[4]="IDXF" | version[1]=1 | nameLen[2] | name | typeLen[2] | type | <file bytes>

const MAGIC = Uint8Array.of(0x49, 0x44, 0x58, 0x46); // "IDXF"
const VERSION = 1;
/** Bytes before the variable-length fields: magic(4)+version(1)+nameLen(2)+typeLen(2). */
const HEADER_MIN = 9;
/** uint16 length cap for the name / type fields. */
const MAX_FIELD = 0xffff;

/** A decrypted private file plus its recovered metadata. `fileName` /
 *  `contentType` are present only when the blob carried a header (post-M25.1
 *  listings); legacy listings leave them undefined and the caller sniffs. */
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
  let off = 7 + name.length;
  out[off] = (type.length >> 8) & 0xff;
  out[off + 1] = type.length & 0xff;
  out.set(type, off + 2);
  return out;
}

/** Prepend the metadata header to `plaintext`. Returns `plaintext` UNCHANGED when
 *  there is no name/type to record (so a headerless listing stays byte-identical
 *  to the pre-M25.1 format) or when a field is implausibly long (> 64 KiB). */
export function prependFileHeader(
  fileName: string | undefined,
  contentType: string | undefined,
  plaintext: Uint8Array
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

/** Detect + strip the metadata header. Returns the original file bytes plus the
 *  recovered name/type when a valid header is present, else the blob untouched
 *  (legacy / no header). Fail-safe: any structural or UTF-8 inconsistency is
 *  treated as "no header" rather than throwing. */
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

/** Magic-byte / leading-token sniff for legacy (headerless) listings — maps the
 *  common file types to `{ contentType, ext }`, or `null` when unrecognized (the
 *  caller then falls back to `.md` for text, `.bin` for binary). Intentionally
 *  small: covers the formats a marketplace download is likely to be. */
export function sniffContentType(bytes: Uint8Array): { contentType: string; ext: string } | null {
  const b = bytes;
  const at = (i: number) => (i < b.length ? b[i] : -1);

  // Binary magics.
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) {
    return { contentType: "image/png", ext: "png" };
  }
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) {
    return { contentType: "image/jpeg", ext: "jpg" };
  }
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) {
    return { contentType: "image/gif", ext: "gif" };
  }
  if (at(0) === 0x25 && at(1) === 0x50 && at(2) === 0x44 && at(3) === 0x46) {
    return { contentType: "application/pdf", ext: "pdf" };
  }
  // RIFF....WEBP
  if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50) {
    return { contentType: "image/webp", ext: "webp" };
  }
  // PK.. — zip / modern office (covers .zip; ext stays generic).
  if (at(0) === 0x50 && at(1) === 0x4b && at(2) === 0x03 && at(3) === 0x04) {
    return { contentType: "application/zip", ext: "zip" };
  }

  // Text-based: decode a prefix and look at the leading token.
  let head: string;
  try {
    head = new TextDecoder("utf-8", { fatal: true }).decode(b.subarray(0, 256)).trimStart();
  } catch {
    return null; // not UTF-8 text → unknown binary
  }
  const lower = head.toLowerCase();
  if (lower.startsWith("<svg")) return { contentType: "image/svg+xml", ext: "svg" };
  if (lower.startsWith("<?xml")) {
    return lower.includes("<svg")
      ? { contentType: "image/svg+xml", ext: "svg" }
      : { contentType: "application/xml", ext: "xml" };
  }
  if (lower.startsWith("<!doctype html") || lower.startsWith("<html")) {
    return { contentType: "text/html", ext: "html" };
  }
  if (head.startsWith("{") || head.startsWith("[")) {
    try {
      JSON.parse(new TextDecoder().decode(b));
      return { contentType: "application/json", ext: "json" };
    } catch {
      // leading brace but not valid JSON → fall through
    }
  }
  return null;
}
