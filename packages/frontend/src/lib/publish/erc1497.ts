// ERC-1497 metaEvidence JSON builder for infodex listings.
//
// The publisher's metaEvidence is one of the four ANS-104 data items that
// M8's `arweave-bundle.ts` signs. It serves two callers:
//   1. Kleros-style arbitration UIs (the `category` / `question` /
//      `rulingOptions` block) — what jurors see when a dispute is raised.
//   2. The infodex viewer + cross-device recovery (M15) — the `infodex`
//      namespace mirrors enough of the on-chain `Listing` struct to verify
//      a manifest matches the on-chain row, plus the off-chain bits that
//      recovery needs (`ivHex`, `fheHandleHex`, `./private.enc` ref).
//
// Determinism assumption: `JSON.stringify` preserves insertion order in modern engines
// and the builder always assembles fields in the same order, so identical
// inputs produce byte-identical bytes — which is what M15 cross-device
// recovery and M8's `manifestId` determinism both lean on.

import { isPermawebUrl } from "@/lib/arweave/gateways";
import { safeHttpUrl } from "@/lib/url";

export const META_EVIDENCE_FILENAME = "metaEvidence.json";
export const PRIVATE_ENC_FILENAME = "private.enc";
export const PUBLIC_MD_FILENAME = "public.md";

export const ERC1497_INFODEX_RULING_TITLES: readonly [string, string] = [
  "Refund buyer",
  "Pay publisher",
] as const;

export const ERC1497_INFODEX_RULING_DESCRIPTIONS: readonly [string, string] = [
  "Refund the buyer — the listing did not match its description.",
  "Pay the publisher — the listing matched its description.",
] as const;

export const ERC1497_INFODEX_QUESTION = "Did the publisher's listing match its public description?";

/** infodex-specific extension to the ERC-1497 standard envelope. Mirrors
 *  the on-chain `Listing` row plus the off-chain commitments needed to
 *  decrypt + verify the bundle. */
export interface InfodexMetaEvidenceFields {
  /** Relative manifest path to the AES-GCM-encrypted private blob. */
  privateRef: string;
  /** 0x-prefixed 12-byte AES-GCM IV. Mirrors `Listing.iv`. */
  ivHex: `0x${string}`;
  /** 0x-prefixed 32-byte FHE ciphertext handle. Mirrors `Listing.keyCt`. */
  fheHandleHex: `0x${string}`;
  /** Plain-text title (the on-chain `bytes32` is padded UTF-8 of this). */
  title: string;
  /** Listing price in USD cents, serialised as decimal string so JSON
   *  consumers don't truncate to Number's 53-bit range. */
  priceCentsUSD: string;
  /** `Copies` enum: 0=Infinite, 1=Limited, 2=Single. Mirrors on-chain. */
  copies: 0 | 1 | 2;
  /** `ReleaseStrategy` enum: 0|1|2. Mirrors on-chain. */
  releaseStrategy: 0 | 1 | 2;
  /** Decimal string of `numCopies` (uint64). */
  numCopies: string;
}

/** Minimal ERC-1497 envelope with the infodex namespace. Only the fields
 *  infodex populates are typed; ERC-1497 permits extra keys. */
export interface MetaEvidence {
  readonly category: string;
  readonly title: string;
  readonly description: string;
  readonly question: string;
  readonly rulingOptions: {
    readonly type: "single-select";
    readonly titles: readonly string[];
    readonly descriptions: readonly string[];
  };
  readonly fileURI: string;
  readonly infodex: InfodexMetaEvidenceFields;
}

export interface BuildMetaEvidenceArgs {
  title: string;
  /** Optional long-form description (defaults to title if omitted). */
  description?: string;
  priceCentsUSD: bigint;
  copies: 0 | 1 | 2;
  releaseStrategy: 0 | 1 | 2;
  numCopies: bigint;
  ivHex: `0x${string}`;
  fheHandleHex: `0x${string}`;
}

/** Build the ERC-1497 metaEvidence object. Field-order stable. */
export function buildMetaEvidence(args: BuildMetaEvidenceArgs): MetaEvidence {
  return {
    category: "infodex listing",
    title: args.title,
    description: args.description ?? args.title,
    question: ERC1497_INFODEX_QUESTION,
    rulingOptions: {
      type: "single-select",
      titles: [...ERC1497_INFODEX_RULING_TITLES],
      descriptions: [...ERC1497_INFODEX_RULING_DESCRIPTIONS],
    },
    // The viewer surfaces the public counterpart at this manifest-relative
    // path; jurors and buyers reach it without leaving the manifest.
    fileURI: `./${PUBLIC_MD_FILENAME}`,
    infodex: {
      privateRef: `./${PRIVATE_ENC_FILENAME}`,
      ivHex: args.ivHex,
      fheHandleHex: args.fheHandleHex,
      title: args.title,
      priceCentsUSD: args.priceCentsUSD.toString(),
      copies: args.copies,
      releaseStrategy: args.releaseStrategy,
      numCopies: args.numCopies.toString(),
    },
  };
}

/** Serialise the metaEvidence to UTF-8 bytes — the exact byte string the
 *  ANS-104 data item is built from. M8's signed-bundle builder calls this
 *  to produce the bytes it hands to `createData`. */
export function metaEvidenceToBytes(me: MetaEvidence): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(me));
}

/** ERC-1497 evidence object (the buyer/seller-submitted artifact descriptor,
 *  distinct from the listing's metaEvidence). The on-chain
 *  `submitEvidence(escrowId, evidenceURI)` string points at one of these,
 *  uploaded to Arweave — jurors read `description` and follow `fileURI` to the
 *  attached artifact. B3's buyer dispute flow builds it. */
export interface Evidence {
  /** Short label shown in the evidence list. */
  readonly name?: string;
  /** Free-text statement the submitter wants the jurors to weigh. */
  readonly description?: string;
  /** URI to the attached artifact. Always a safe Arweave permaweb http(s) URL
   *  post-`parseEvidence` (or `undefined`). */
  readonly fileURI?: string;
}

export interface BuildEvidenceArgs {
  name: string;
  description: string;
  fileURI: string;
}

/** Build the ERC-1497 evidence object. Field-order stable (mirrors
 *  `buildMetaEvidence`), so identical inputs serialise byte-identically. */
export function buildEvidence(args: BuildEvidenceArgs): Evidence {
  return {
    name: args.name,
    description: args.description,
    fileURI: args.fileURI,
  };
}

/** Serialise the evidence object to UTF-8 bytes — the exact byte string the
 *  ANS-104 evidence data item is built from. */
export function evidenceToBytes(e: Evidence): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(e));
}

/** Lengths beyond which untrusted evidence text is truncated (mirrors the caps
 *  in `lib/profile/manifest.ts`). */
const EVIDENCE_MAX = {
  name: 120,
  description: 4000,
} as const;

function cappedString(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s ? s.slice(0, max) : undefined;
}

/** Accept an evidence `fileURI` only if it is a safe http(s) URL AND an Arweave
 *  permaweb URL — mirrors `manifest.ts`'s `safePermawebUrl`. Court evidence must
 *  be permanent + immutable and the link is rendered for jurors/parties to click,
 *  so a non-Arweave host or a `javascript:`/`data:` URI is dropped to `undefined`. */
function safeEvidenceFileUri(u: unknown): string | undefined {
  const s = safeHttpUrl(u);
  return s && isPermawebUrl(s) ? s : undefined;
}

/** Sanitise an UNTRUSTED evidence object — JSON fetched from an
 *  attacker-controlled `evidenceURI` — into a safe `Evidence`. Mirrors
 *  `parseProfileManifest`: caps `name`/`description`, drops a non-permaweb
 *  `fileURI`, and never throws (a `null`/garbage input yields an empty-but-valid
 *  object). The render site (`court-progress.tsx`) guards each field, so all
 *  three are optional. The write path (`buildEvidence`) is unchanged — it still
 *  emits all three keys in stable order, preserving byte-stability. */
export function parseEvidence(raw: unknown): Evidence {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    name: cappedString(o.name, EVIDENCE_MAX.name),
    description: cappedString(o.description, EVIDENCE_MAX.description),
    fileURI: safeEvidenceFileUri(o.fileURI),
  };
}

/** Length caps for untrusted metaEvidence text (mirrors `EVIDENCE_MAX`). */
const META_EVIDENCE_MAX = {
  category: 120,
  title: 200,
  description: 8000,
  question: 400,
  ruling: 400,
  ref: 400,
} as const;

/** Cap each entry of an untrusted ruling-option array (bounded count + length);
 *  fall back to the canonical infodex options when absent/malformed. */
function cappedRulingList(v: unknown, fallback: readonly [string, string]): string[] {
  if (!Array.isArray(v)) return [...fallback];
  return v.slice(0, 8).map((s) => cappedString(s, META_EVIDENCE_MAX.ruling) ?? "");
}

/** Accept a `0x`-prefixed hex string; anything else collapses to `0x`. */
function hexOrEmpty(v: unknown): `0x${string}` {
  return typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v) ? (v as `0x${string}`) : "0x";
}

/** Coerce an untrusted value to the `0|1|2` enum band (defaults to 0). */
function enum012(v: unknown): 0 | 1 | 2 {
  return v === 1 ? 1 : v === 2 ? 2 : 0;
}

/** Coerce an untrusted value to a non-negative decimal STRING (the wire form for
 *  the uint fields); anything else collapses to "0". */
function decimalString(v: unknown): string {
  if (typeof v === "string" && /^\d+$/.test(v)) return v;
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return String(v);
  return "0";
}

/** Sanitise an UNTRUSTED metaEvidence object — JSON fetched from Arweave, whose
 *  bytes an attacker could control — into a shape-valid, length-bounded
 *  `MetaEvidence`. Mirrors `parseEvidence`: never throws, caps every renderable
 *  string, and coerces the protocol fields (hex handles, enums, decimal-string
 *  uints) to their expected types. This closes the L7 latent-XSS: even a future
 *  caller that renders `fetchMetaEvidence`'s result raw can only be fed bounded,
 *  well-typed text. As with `parseEvidence`, the render site must still escape —
 *  this bounds size + coerces types, it does not itself neutralise HTML. */
export function parseMetaEvidence(raw: unknown): MetaEvidence {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const ro =
    o.rulingOptions && typeof o.rulingOptions === "object"
      ? (o.rulingOptions as Record<string, unknown>)
      : {};
  const ix = o.infodex && typeof o.infodex === "object" ? (o.infodex as Record<string, unknown>) : {};
  return {
    category: cappedString(o.category, META_EVIDENCE_MAX.category) ?? "",
    title: cappedString(o.title, META_EVIDENCE_MAX.title) ?? "",
    description: cappedString(o.description, META_EVIDENCE_MAX.description) ?? "",
    question: cappedString(o.question, META_EVIDENCE_MAX.question) ?? ERC1497_INFODEX_QUESTION,
    rulingOptions: {
      type: "single-select",
      titles: cappedRulingList(ro.titles, ERC1497_INFODEX_RULING_TITLES),
      descriptions: cappedRulingList(ro.descriptions, ERC1497_INFODEX_RULING_DESCRIPTIONS),
    },
    fileURI: cappedString(o.fileURI, META_EVIDENCE_MAX.ref) ?? "",
    infodex: {
      privateRef: cappedString(ix.privateRef, META_EVIDENCE_MAX.ref) ?? "",
      ivHex: hexOrEmpty(ix.ivHex),
      fheHandleHex: hexOrEmpty(ix.fheHandleHex),
      title: cappedString(ix.title, META_EVIDENCE_MAX.title) ?? "",
      priceCentsUSD: decimalString(ix.priceCentsUSD),
      copies: enum012(ix.copies),
      releaseStrategy: enum012(ix.releaseStrategy),
      numCopies: decimalString(ix.numCopies),
    },
  };
}
