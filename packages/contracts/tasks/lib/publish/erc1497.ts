/// ERC-1497 metaEvidence JSON builder — Node parity port of the write-side of
/// `packages/frontend/src/lib/publish/erc1497.ts` (the untrusted-input
/// `parseMetaEvidence` / evidence helpers are frontend-only and not ported).
///
/// The publisher's metaEvidence is one of the four ANS-104 data items the
/// bundle builder signs. Field order is FIXED: `JSON.stringify` preserves
/// insertion order, so identical inputs produce byte-identical bytes — the
/// property both cross-device recovery and `manifestId` determinism lean on.
/// `test/DemoManifestParity.ts` pins the frontend's frozen vectors against
/// this port.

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
  /** Listing price in USD cents, serialised as decimal string. */
  priceCentsUSD: string;
  /** Copy-category enum, replayed verbatim from the publish inputs. */
  copies: 0 | 1 | 2;
  /** `ReleaseStrategy` enum: 0|1|2. Mirrors on-chain. */
  releaseStrategy: 0 | 1 | 2;
  /** Decimal string of `numCopies` (uint64). */
  numCopies: string;
}

/** Minimal ERC-1497 envelope with the infodex namespace. */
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
 *  ANS-104 data item is built from. */
export function metaEvidenceToBytes(me: MetaEvidence): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(me));
}
