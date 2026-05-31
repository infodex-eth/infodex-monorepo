// Read-side Arweave helpers for the listing detail + re-list flows.
//
// Publishers upload an ANS-104 path manifest whose id is committed on-chain
// as `Listing.manifestId` (see `lib/publish/arweave-bundle.ts`). Gateways
// serve `<gateway>/<base64url(manifestId)>` as the manifest's `index.path`
// (= metaEvidence.json), and `<...>/public.md` / `<...>/private.enc` resolve
// to the public markdown / encrypted private blob via the path manifest.
//
// Every content fetch goes through `fetchWithGatewayFallback`, which tries
// `arweave.net` first (canonical) and falls back to `turbo-gateway.com`
// (instant for fresh uploads) on a 404 / network error / per-gateway
// timeout — see `gateways.ts`.

import { hexToBytes } from "viem";
import { PRIVATE_ENC_FILENAME, type MetaEvidence } from "@/lib/publish/erc1497";
import { ARWEAVE_GATEWAYS, ARWEAVE_GATEWAY_TIMEOUT_MS, PRIMARY_ARWEAVE_GATEWAY } from "./gateways";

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

/** Build a display URL for a manifest id, optionally with a path inside the
 *  path manifest (e.g. "public.md"). Uses the canonical primary gateway —
 *  for content the app *fetches* (vs links), prefer the fallback-capable
 *  `fetchWithGatewayFallback`. */
export function arweaveUrl(manifestIdHex: `0x${string}`, pathInManifest?: string): string {
  const id = manifestIdToArweavePath(manifestIdHex);
  return pathInManifest
    ? `${PRIMARY_ARWEAVE_GATEWAY}/${id}/${pathInManifest}`
    : `${PRIMARY_ARWEAVE_GATEWAY}/${id}`;
}

/** Fetch a manifest path, trying each gateway in `ARWEAVE_GATEWAYS` order.
 *  Returns the first `res.ok`. Falls through to the next gateway on a
 *  non-ok status (incl. the 404 a not-yet-propagated arweave.net returns),
 *  a thrown network error, or a per-gateway timeout. A caller-supplied
 *  `init.signal` abort is propagated (not a fall-through) — that's an
 *  intentional cancellation. Throws an `AggregateError` if every gateway
 *  fails. */
export async function fetchWithGatewayFallback(
  manifestIdHex: `0x${string}`,
  pathInManifest?: string,
  init?: RequestInit
): Promise<Response> {
  const id = manifestIdToArweavePath(manifestIdHex);
  const suffix = pathInManifest ? `/${pathInManifest}` : "";
  const callerSignal = init?.signal ?? undefined;
  const errors: unknown[] = [];

  for (const gateway of ARWEAVE_GATEWAYS) {
    if (callerSignal?.aborted) throw new DOMException("Aborted", "AbortError");

    const url = `${gateway}/${id}${suffix}`;
    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, ARWEAVE_GATEWAY_TIMEOUT_MS);
    const onCallerAbort = () => timeoutController.abort();
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      const res = await fetch(url, { ...init, signal: timeoutController.signal });
      if (res.ok) return res;
      errors.push(new Error(`${gateway}: HTTP ${res.status}`));
    } catch (err) {
      // A caller abort (not our timeout) is intentional — stop, don't retry.
      if (callerSignal?.aborted && !timedOut) {
        throw err instanceof Error ? err : new DOMException("Aborted", "AbortError");
      }
      errors.push(err);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  throw new AggregateError(errors, `all Arweave gateways failed for ${id}${suffix}`);
}

export async function fetchMetaEvidence(
  manifestIdHex: `0x${string}`,
  init?: RequestInit
): Promise<MetaEvidence> {
  const res = await fetchWithGatewayFallback(manifestIdHex, undefined, init);
  return (await res.json()) as MetaEvidence;
}

export async function fetchPublicMd(
  manifestIdHex: `0x${string}`,
  init?: RequestInit
): Promise<string> {
  const res = await fetchWithGatewayFallback(manifestIdHex, "public.md", init);
  return await res.text();
}

/** Fetch the encrypted `private.enc` blob (AES-128-GCM, IV-prefixed). The
 *  bytes are opaque without the AES key recovered via `userDecrypt`; see
 *  `lib/publish/recover-content.ts`. */
export async function fetchPrivateEnc(
  manifestIdHex: `0x${string}`,
  init?: RequestInit
): Promise<Uint8Array> {
  const res = await fetchWithGatewayFallback(manifestIdHex, PRIVATE_ENC_FILENAME, init);
  return new Uint8Array(await res.arrayBuffer());
}

/** True if the manifest (and its `index.path` target, metaEvidence.json) is
 *  retrievable from any gateway. M15 uses this to detect a "bricked" upload:
 *  the on-chain `Listing.manifestId` is always set, but the Arweave bundle is
 *  missing when the publisher's device died between `createListing` and the
 *  four-item Turbo upload. Since the manifest uploads LAST, a 200 here implies
 *  the whole bundle landed; an `AggregateError` (every gateway 404/errored)
 *  means it didn't. A total gateway outage reads as `false` → at worst a
 *  spurious "Finish upload" CTA whose re-upload is idempotent (byte-identical
 *  ids). */
export async function manifestExists(manifestIdHex: `0x${string}`): Promise<boolean> {
  try {
    await fetchWithGatewayFallback(manifestIdHex);
    return true;
  } catch {
    return false;
  }
}
