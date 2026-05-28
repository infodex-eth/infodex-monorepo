// Read-side Arweave helpers for the listing detail page.
//
// Publishers upload an ANS-104 path manifest whose id is committed on-chain
// as `Listing.manifestId` (see `lib/publish/arweave-bundle.ts`). Gateways
// serve `https://arweave.net/<base64url(manifestId)>` as the manifest's
// `index.path` (= metaEvidence.json), and `<...>/public.md` resolves to the
// public markdown via the path manifest. This module wraps both reads.

import { hexToBytes } from "viem";
import type { MetaEvidence } from "@/lib/publish/erc1497";

const ARWEAVE_GATEWAY_BASE = "https://arweave.net";

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Convert the on-chain `bytes32 manifestId` hex into the base64url id that
 *  Arweave gateways accept in URLs. */
export function manifestIdToArweavePath(manifestIdHex: `0x${string}`): string {
  return bytesToBase64Url(hexToBytes(manifestIdHex));
}

/** Build the gateway URL for a manifest id, optionally with a path inside
 *  the path manifest (e.g. "public.md"). */
export function arweaveUrl(manifestIdHex: `0x${string}`, pathInManifest?: string): string {
  const id = manifestIdToArweavePath(manifestIdHex);
  return pathInManifest
    ? `${ARWEAVE_GATEWAY_BASE}/${id}/${pathInManifest}`
    : `${ARWEAVE_GATEWAY_BASE}/${id}`;
}

export async function fetchMetaEvidence(manifestIdHex: `0x${string}`): Promise<MetaEvidence> {
  const res = await fetch(arweaveUrl(manifestIdHex));
  if (!res.ok) throw new Error(`metaEvidence fetch failed: ${res.status}`);
  return (await res.json()) as MetaEvidence;
}

export async function fetchPublicMd(manifestIdHex: `0x${string}`): Promise<string> {
  const res = await fetch(arweaveUrl(manifestIdHex, "public.md"));
  if (!res.ok) throw new Error(`public.md fetch failed: ${res.status}`);
  return await res.text();
}
