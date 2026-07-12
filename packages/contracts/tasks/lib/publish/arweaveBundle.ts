import { createData, type EthereumSigner } from "@dha-team/arbundles";
import {
  buildMetaEvidence,
  metaEvidenceToBytes,
  META_EVIDENCE_FILENAME,
  PRIVATE_ENC_FILENAME,
  PUBLIC_MD_FILENAME,
  type BuildMetaEvidenceArgs,
  type MetaEvidence,
} from "./erc1497";

/// ANS-104 signed-bundle builder — Node parity port of
/// `packages/frontend/src/lib/publish/arweave-bundle.ts`, with arbundles'
/// own `EthereumSigner` in place of the browser `BurnerEthereumSigner`
/// wrapper (both sign EIP-191 via RFC-6979, so the signed bytes — and
/// therefore every data-item id — are identical for the same key;
/// `test/DemoManifestParity.ts` pins the frontend's frozen vectors).
///
/// Each listing publishes four ANS-104 data items in this order:
///   1. `public.md`           — the markdown counterpart (text/markdown)
///   2. `private.enc`         — AES-GCM blob from `encryptPrivate`
///   3. `metaEvidence.json`   — ERC-1497 envelope from `erc1497.ts`
///   4. `manifest.json`       — Arweave path manifest pointing at items 1-3
///
/// The manifest item's id (`sha256(signature)` per ANS-104) is the on-chain
/// `bytes32 manifestId` carried into `createListing`. Gateways serve
/// `https://arweave.net/<base64url(manifestId)>` as the manifest's
/// `index.path` (= `metaEvidence.json`).
///
/// No `anchor` / `target` on any item — both default to absent, keeping the
/// signed bytes a pure function of (data, tags, owner); adding either would
/// break the cross-device recovery determinism.

export const MANIFEST_FILENAME = "manifest.json";
export const ARWEAVE_MANIFEST_CONTENT_TYPE = "application/x.arweave-manifest+json";
export const ARWEAVE_MANIFEST_VERSION = "0.2.0";

/** One signed ANS-104 data item, ready to hand to Turbo. */
export interface SignedDataItem {
  /** Base64url ANS-104 id (32-byte sha256 of the signature). */
  readonly id: string;
  /** Raw 32-byte id bytes. The manifest item's `rawId` is also the
   *  on-chain `bytes32 manifestId`. */
  readonly rawId: Uint8Array;
  /** Hex-encoded id (0x-prefixed) for contract calldata. */
  readonly idHex: `0x${string}`;
  /** Fully-signed binary, byte-for-byte the Turbo upload payload. */
  readonly signedBytes: Uint8Array;
  /** Cached byte length. */
  readonly byteCount: number;
}

/** Arweave path-manifest JSON (spec: arweave/path-manifest). */
export interface ArweavePathManifest {
  readonly manifest: "arweave/paths";
  readonly version: typeof ARWEAVE_MANIFEST_VERSION;
  readonly index: { readonly path: string };
  readonly paths: Readonly<Record<string, { readonly id: string }>>;
}

export interface SignedBundle {
  readonly publicMd: SignedDataItem;
  readonly privateEnc: SignedDataItem;
  readonly metaEvidence: SignedDataItem;
  readonly manifest: SignedDataItem;
  /** Convenience alias of `manifest.idHex` — the value that lands on-chain
   *  as `Listing.manifestId` and forms the `arweave.net/<id>` URI. */
  readonly manifestId: `0x${string}`;
  readonly metaEvidenceJson: MetaEvidence;
  readonly manifestJson: ArweavePathManifest;
}

export interface BuildSignedBundleArgs {
  signer: EthereumSigner;
  /** Markdown bytes for `public.md`. */
  publicMd: Uint8Array;
  /** Output of `encryptPrivate({key, iv, plaintext})` — the self-contained
   *  `iv ‖ ciphertext ‖ tag` blob. */
  privateEnc: Uint8Array;
  /** Form args + iv + FHE handle for the ERC-1497 builder. */
  metaEvidence: BuildMetaEvidenceArgs;
}

async function signItem(
  signer: EthereumSigner,
  data: Uint8Array,
  contentType: string,
): Promise<SignedDataItem> {
  const item = createData(data, signer, {
    tags: [{ name: "Content-Type", value: contentType }],
  });
  await item.sign(signer);
  const rawId = new Uint8Array(item.rawId);
  const signedBytes = new Uint8Array(item.getRaw());
  return {
    id: item.id,
    rawId,
    idHex: `0x${Buffer.from(rawId).toString("hex")}`,
    signedBytes,
    byteCount: signedBytes.byteLength,
  };
}

/** Build all four signed ANS-104 data items in spec order. */
export async function buildSignedBundle(args: BuildSignedBundleArgs): Promise<SignedBundle> {
  // Items 1-3 must be signed before the manifest because the manifest
  // embeds their ids.
  const publicMd = await signItem(args.signer, args.publicMd, "text/markdown");
  const privateEnc = await signItem(args.signer, args.privateEnc, "application/octet-stream");
  const metaEvidenceJson = buildMetaEvidence(args.metaEvidence);
  const metaEvidence = await signItem(
    args.signer,
    metaEvidenceToBytes(metaEvidenceJson),
    "application/json",
  );

  const manifestJson: ArweavePathManifest = {
    manifest: "arweave/paths",
    version: ARWEAVE_MANIFEST_VERSION,
    // `arweave.net/<manifestId>` returns this entry's content — set to
    // `metaEvidence.json` so jurors / viewers land on the descriptor.
    index: { path: META_EVIDENCE_FILENAME },
    paths: {
      [PUBLIC_MD_FILENAME]: { id: publicMd.id },
      [PRIVATE_ENC_FILENAME]: { id: privateEnc.id },
      [META_EVIDENCE_FILENAME]: { id: metaEvidence.id },
    },
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifestJson));
  const manifest = await signItem(args.signer, manifestBytes, ARWEAVE_MANIFEST_CONTENT_TYPE);

  return {
    publicMd,
    privateEnc,
    metaEvidence,
    manifest,
    manifestId: manifest.idHex,
    metaEvidenceJson,
    manifestJson,
  };
}
