// ANS-104 signed-bundle builder for the publish flow.
//
// Each listing publishes four ANS-104 data items in this order:
//   1. `public.md`           — the markdown counterpart (Content-Type: text/markdown)
//   2. `private.enc`         — AES-GCM blob from M5's `encryptPrivate`
//   3. `metaEvidence.json`   — ERC-1497 envelope from M8's `erc1497.ts`
//   4. `manifest.json`       — Arweave path manifest pointing at items 1-3
//
// The manifest item's id (`sha256(signature)` per ANS-104) is the on-chain
// `bytes32 manifestId` carried into `createListing` (M4.1). Gateways serve
// `https://arweave.net/<base64url(manifestId)>` as the manifest's
// `index.path` (= `metaEvidence.json`), so the listing's `metaEvidenceURI`
// resolves directly to the metaEvidence JSON for viewers and jurors.
//
// Determinism (carry-forwards from M1 + M5):
//   - M1's `BurnerEthereumSigner` signs via RFC 6979, so identical
//     (privKey, message) → identical 65-byte r||s||v.
//   - M5's `encryptPrivate` is byte-deterministic for (key, iv, plaintext).
//   - `createData` + `JSON.stringify` are deterministic on field/insertion
//     order — we feed them the same inputs every time.
// Net effect: M15 cross-device recovery can reconstruct byte-identical
// data items + manifestId from (wallet, on-chain Listing, original inputs).
//
// Bundle handling: `@dha-team/arbundles` ships with `@ardrive/turbo-sdk`
// already manualChunked into the `turbo-sdk` chunk in M7's vite.config.ts,
// so importing the web bundle here doesn't bloat the base bundle. The
// import is dynamic so non-publish pages don't pay for it either.

import { bytesToHex, type Hex } from "viem";
import type { BurnerEthereumSigner } from "@/lib/burner/burner-signer";
import {
  buildMetaEvidence,
  metaEvidenceToBytes,
  META_EVIDENCE_FILENAME,
  PRIVATE_ENC_FILENAME,
  PUBLIC_MD_FILENAME,
  type BuildMetaEvidenceArgs,
  type MetaEvidence,
} from "./erc1497";

type ArbundlesModule = typeof import("@dha-team/arbundles/web");

// Test seam — production calls the dynamic import directly. Mirrors the
// `_setSdkLoaderForTesting` pattern from M6/M7.
let _arbundlesLoader: () => Promise<ArbundlesModule> = () => import("@dha-team/arbundles/web");

export function _setArbundlesLoaderForTesting(loader: () => Promise<ArbundlesModule>): void {
  _arbundlesLoader = loader;
}

export const MANIFEST_FILENAME = "manifest.json";
export const ARWEAVE_MANIFEST_CONTENT_TYPE = "application/x.arweave-manifest+json";
export const ARWEAVE_MANIFEST_VERSION = "0.2.0";

/** One signed ANS-104 data item, ready to hand to Turbo's
 *  `uploadDataItem` (M7) or persist into IDB (M10). */
export interface SignedDataItem {
  /** Base64url ANS-104 id (32-byte sha256 of the signature). */
  readonly id: string;
  /** Raw 32-byte id bytes. The manifest item's `rawId` is also the
   *  on-chain `bytes32 manifestId`. */
  readonly rawId: Uint8Array;
  /** Hex-encoded id (0x-prefixed). Convenience for callers wiring to
   *  contract calldata; manifest item's `idHex` = `manifestId` argument. */
  readonly idHex: Hex;
  /** Fully-signed binary, byte-for-byte the Turbo upload payload. */
  readonly signedBytes: Uint8Array;
  /** Cached byte length so IDB / Turbo cost queries don't re-measure. */
  readonly byteCount: number;
}

/** Arweave path-manifest JSON (spec: https://specs.arweave.net/?tx=arweave/path-manifest). */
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
  readonly manifestId: Hex;
  /** Built metaEvidence object (so callers can pin / display fields without
   *  re-parsing the bytes). */
  readonly metaEvidenceJson: MetaEvidence;
  /** Built manifest object (same rationale). */
  readonly manifestJson: ArweavePathManifest;
}

export interface BuildSignedBundleArgs {
  signer: BurnerEthereumSigner;
  /** Markdown bytes for `public.md`. UTF-8 already encoded so callers can
   *  decide whether `public.md` is a literal `.md` or an inlined HTML
   *  fragment without round-tripping through a string here. */
  publicMd: Uint8Array;
  /** Output of `encryptPrivate({key, iv, plaintext})` from M5 — the
   *  self-contained `iv ‖ ciphertext ‖ tag` blob. */
  privateEnc: Uint8Array;
  /** Form args + iv + FHE handle for the ERC-1497 builder. */
  metaEvidence: BuildMetaEvidenceArgs;
}

// Arbundles types `Signer.publicKey` as `Buffer`. Our `BurnerEthereumSigner`
// holds `Uint8Array` — Buffer extends Uint8Array, so `bytes.set(_owner, …)`
// and `_owner.byteLength` work at runtime. Wrapping rather than `as unknown`
// makes the boundary explicit and decouples future BurnerEthereumSigner
// changes (e.g. swapping in arbundles' own EthereumSigner) from this file.
function asArbundlesSigner(signer: BurnerEthereumSigner): unknown {
  return {
    publicKey: signer.publicKey,
    signatureType: signer.signatureType,
    signatureLength: signer.signatureLength,
    ownerLength: signer.ownerLength,
    sign: (message: Uint8Array) => signer.sign(message),
  };
}

async function signItem(
  sdk: ArbundlesModule,
  signer: BurnerEthereumSigner,
  data: Uint8Array,
  contentType: string
): Promise<SignedDataItem> {
  // No `anchor` / `target` — both default to absent, which keeps the
  // signed bytes a pure function of (data, tags, owner). Adding either
  // would mean threading per-listing entropy through M11 and would break
  // the M15 recovery determinism property.
  const arbundlesSigner = asArbundlesSigner(signer);
  // `createData` typings reject our wrapper, but the wrapper supplies every
  // member the implementation reads. Cast at the boundary.
  const item = sdk.createData(data, arbundlesSigner as never, {
    tags: [{ name: "Content-Type", value: contentType }],
  });
  await item.sign(arbundlesSigner as never);
  const rawId = new Uint8Array(item.rawId);
  const signedBytes = new Uint8Array(item.getRaw());
  return {
    id: item.id,
    rawId,
    idHex: bytesToHex(rawId),
    signedBytes,
    byteCount: signedBytes.byteLength,
  };
}

/** Build all four signed ANS-104 data items in spec order. */
export async function buildSignedBundle(args: BuildSignedBundleArgs): Promise<SignedBundle> {
  const sdk = await _arbundlesLoader();

  // Items 1-3 must be signed before the manifest because the manifest
  // embeds their ids.
  const publicMd = await signItem(sdk, args.signer, args.publicMd, "text/markdown");
  const privateEnc = await signItem(sdk, args.signer, args.privateEnc, "application/octet-stream");
  const metaEvidenceJson = buildMetaEvidence(args.metaEvidence);
  const metaEvidence = await signItem(
    sdk,
    args.signer,
    metaEvidenceToBytes(metaEvidenceJson),
    "application/json"
  );

  const manifestJson: ArweavePathManifest = {
    manifest: "arweave/paths",
    version: ARWEAVE_MANIFEST_VERSION,
    // `arweave.net/<manifestId>` will return this entry's content — set to
    // `metaEvidence.json` so jurors / viewers land on the descriptor without
    // an extra hop.
    index: { path: META_EVIDENCE_FILENAME },
    paths: {
      [PUBLIC_MD_FILENAME]: { id: publicMd.id },
      [PRIVATE_ENC_FILENAME]: { id: privateEnc.id },
      [META_EVIDENCE_FILENAME]: { id: metaEvidence.id },
    },
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifestJson));
  const manifest = await signItem(sdk, args.signer, manifestBytes, ARWEAVE_MANIFEST_CONTENT_TYPE);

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

/** Sign a single ANS-104 data item (loads the arbundles SDK on demand). The
 *  publish flow's four-item bundle is built by `buildSignedBundle`; B3's buyer
 *  evidence flow reuses this lighter primitive to sign the evidence artifact
 *  and its ERC-1497 JSON wrapper independently — no manifest, no four-item
 *  ordering. Same `signItem` core, so the determinism properties carry over. */
export async function signSingleDataItem({
  signer,
  data,
  contentType,
}: {
  signer: BurnerEthereumSigner;
  data: Uint8Array;
  contentType: string;
}): Promise<SignedDataItem> {
  const sdk = await _arbundlesLoader();
  return signItem(sdk, signer, data, contentType);
}
