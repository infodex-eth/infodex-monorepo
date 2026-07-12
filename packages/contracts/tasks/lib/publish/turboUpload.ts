import { TurboFactory } from "@ardrive/turbo-sdk/node";
import type { SignedDataItem } from "./arweaveBundle";

/// Node-side Turbo uploader for listing bundles — the upload mechanics mirror
/// `packages/frontend/scripts/deploy-arweave.ts` (the proven Node path).
///
/// FREE-TIER ONLY by design: the Sepolia Turbo Payment Service
/// (payment.ardrive.dev) has been DNS-dead since 2026-07, so every data item
/// MUST fit under the upload service's free limit (~105 KiB). Demo-listing
/// items are a few KB, so this is a hard assert rather than a payment path —
/// no Payment Service is ever configured or contacted.
///
/// Dedupe: arbundles' `EthereumSigner` signs via RFC-6979, so identical
/// `(key, data, tags)` → identical data-item id. The presence check (Turbo
/// status endpoint, gateway HEAD fallback) short-circuits re-uploads, making
/// re-runs no-ops.

const UPLOAD_SERVICE_URL = "https://upload.ardrive.io";
const UPLOAD_INFO_URL = `${UPLOAD_SERVICE_URL}/info`;
const FREE_UPLOAD_LIMIT_FALLBACK_BYTES = 100 * 1024;
const FREE_TIER_SAFETY_MARGIN_BYTES = 1024;
const DEFAULT_GATEWAY = "https://arweave.net";

/** The live free-tier byte limit, from the upload service's /info (fallback
 *  deliberately a little UNDER the live ~107,520 so an /info failure errs on
 *  the strict side). */
export async function getFreeUploadLimitBytes(): Promise<number> {
  try {
    const resp = await fetch(UPLOAD_INFO_URL);
    if (!resp.ok) return FREE_UPLOAD_LIMIT_FALLBACK_BYTES;
    const info = (await resp.json()) as { freeUploadLimitBytes?: unknown };
    const limit = info.freeUploadLimitBytes;
    if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
      return limit;
    }
    return FREE_UPLOAD_LIMIT_FALLBACK_BYTES;
  } catch {
    return FREE_UPLOAD_LIMIT_FALLBACK_BYTES;
  }
}

/** Presence check for the dedupe skip. The Turbo status endpoint is
 *  authoritative for anything uploaded through Turbo and immune to gateway
 *  propagation lag; the gateway HEAD is the fallback for other routes (only a
 *  followed 2xx counts — arweave.net 302-redirects every /<id>). */
export async function itemExists(id: string, gateway = DEFAULT_GATEWAY): Promise<boolean> {
  try {
    const status = await fetch(`${UPLOAD_SERVICE_URL}/v1/tx/${id}/status`);
    if (status.ok) return true;
  } catch {
    // fall through to the gateway check
  }
  try {
    const resp = await fetch(`${gateway}/${id}`, { method: "HEAD", redirect: "follow" });
    return resp.ok;
  } catch {
    return false;
  }
}

/** `/raw/<id>` is served directly (no per-id sandbox redirect), so a HEAD 200
 *  there is a clean "indexed on this gateway" signal for fresh uploads. */
export async function rawIndexed(id: string, gateway = DEFAULT_GATEWAY): Promise<boolean> {
  try {
    const resp = await fetch(`${gateway}/raw/${id}`, { method: "HEAD", redirect: "follow" });
    return resp.ok;
  } catch {
    return false;
  }
}

export interface UploadResult {
  readonly id: string;
  readonly bytes: number;
  /** false when the dedupe check found the item already on Arweave. */
  readonly uploaded: boolean;
}

/**
 * Upload signed data items through Turbo's free tier. Throws before ANY
 * upload if an item exceeds the free limit (there is no payment path).
 *
 * @param privateKeyHex 0x-prefixed secp256k1 key — the Turbo-authenticated
 *        identity (matches the ANS-104 signer for a same-owner bundle).
 * @param items signed items in upload order (children before their manifest,
 *        so a partial failure never leaves a manifest pointing at nothing).
 */
export async function uploadItems(
  privateKeyHex: string,
  items: readonly { label: string; item: SignedDataItem }[],
  opts?: { dryRun?: boolean; log?: (line: string) => void },
): Promise<UploadResult[]> {
  const log = opts?.log ?? console.log;
  const freeGate = (await getFreeUploadLimitBytes()) - FREE_TIER_SAFETY_MARGIN_BYTES;
  for (const { label, item } of items) {
    if (item.byteCount > freeGate) {
      throw new Error(
        `uploadItems: "${label}" is ${item.byteCount} bytes — over the Turbo free tier ` +
          `(${freeGate} B usable) and the Sepolia Payment Service is dead. Shrink the item.`,
      );
    }
  }

  const turbo = TurboFactory.authenticated({ privateKey: privateKeyHex, token: "ethereum" });
  const results: UploadResult[] = [];
  for (const { label, item } of items) {
    if (await itemExists(item.id)) {
      log(`   cached   ${label}  (${item.byteCount} B)  → ${item.id}`);
      results.push({ id: item.id, bytes: item.byteCount, uploaded: false });
      continue;
    }
    if (opts?.dryRun) {
      log(`   would-upload ${label}  (${item.byteCount} B)  → ${item.id}`);
      results.push({ id: item.id, bytes: item.byteCount, uploaded: false });
      continue;
    }
    const buf = Buffer.from(item.signedBytes);
    await turbo.uploadSignedDataItem({
      dataItemStreamFactory: () => buf,
      dataItemSizeFactory: () => buf.length,
    });
    log(`   uploaded ${label}  (${item.byteCount} B)  → ${item.id}`);
    results.push({ id: item.id, bytes: item.byteCount, uploaded: true });
  }
  return results;
}
