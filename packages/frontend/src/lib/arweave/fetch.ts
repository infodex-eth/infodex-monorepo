// Read-side Arweave helpers for the listing detail + re-list flows.
//
// Publishers upload an ANS-104 path manifest (built in `lib/publish/arweave-bundle.ts`)
// whose id is committed on-chain as `Listing.manifestId`. Its `index.path` is
// `metaEvidence.json`; the sibling paths `public.md` / `private.enc` point at
// the other data items. Resolving that content has two very different timing
// profiles, so every content fetch RACES several legs (see `gateways.ts`):
//
//   1. Settled — `arweave.net/<manifestId>/<path>`. Gateway-side manifest-path
//      resolution; definitive once the bundle has propagated, but a fresh
//      upload 404s here for minutes (indexing/unbundling lag).
//   2. Serve-by-id — one client-side resolution leg PER `SERVE_BY_ID_GATEWAYS`
//      entry (`/raw/<id>`): fetch the raw manifest JSON by id, parse it in the
//      browser, then fetch the child file by id, all on the same gateway. Needs
//      no gateway-side indexing, so turbo-gateway.com (the bundler's optimistic
//      cache) resolves a fresh upload within seconds — and because it's fanned
//      out, arweave.net's own `/raw/` still resolves when turbo-gateway.com is
//      down, instead of the read dying with it.
//
// First leg to return `res.ok` wins; the in-flight losers are then aborted.
// (The winner's body is safe: `fetchWithTimeout` detaches each response from
// this signal once its headers arrive.) If every leg fails, an `AggregateError`
// is thrown.

import { hexToBytes } from "viem";
import {
  parseEvidence,
  parseMetaEvidence,
  PRIVATE_ENC_FILENAME,
  PUBLIC_MD_FILENAME,
  type Evidence,
  type MetaEvidence,
} from "@/lib/publish/erc1497";
import { parseProfileManifest, type ProfileManifest } from "@/lib/profile/manifest";
import {
  ARWEAVE_GATEWAY_TIMEOUT_MS,
  PRIMARY_ARWEAVE_GATEWAY,
  SERVE_BY_ID_BACKOFF_BASE_MS,
  SERVE_BY_ID_BACKOFF_MAX_MS,
  SERVE_BY_ID_GATEWAYS,
  SERVE_BY_ID_MAX_ATTEMPTS,
} from "./gateways";

// `isPermawebUrl` moved to `gateways.ts` (so `lib/profile/manifest.ts` can use it
// without the fetch.ts↔manifest.ts cycle). Re-exported here so existing importers
// (`arweave-image.tsx`, `fetch.test.ts`) resolve it from `@/lib/arweave/fetch`.
export { isPermawebUrl } from "./gateways";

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
 *  for content the app *fetches* (vs links), prefer `fetchManifestContent`. */
export function arweaveUrl(manifestIdHex: `0x${string}`, pathInManifest?: string): string {
  const id = manifestIdToArweavePath(manifestIdHex);
  return pathInManifest
    ? `${PRIMARY_ARWEAVE_GATEWAY}/${id}/${pathInManifest}`
    : `${PRIMARY_ARWEAVE_GATEWAY}/${id}`;
}

/** Extract the bare Arweave data-item id from an `evidenceURI` — the form
 *  gateways accept at `/raw/<id>`. Accepts a full gateway URL
 *  (`https://arweave.net/<id>`), an `ar://<id>` URI, a bare id, and any of those
 *  with a trailing `/<path>` (or query/hash), returning just the first path
 *  segment. Pure (no fetch) — unit-tested across every input form. */
export function parseArweaveId(uri: string): string {
  let s = uri.trim();
  if (/^ar:\/\//i.test(s)) {
    s = s.slice("ar://".length);
  } else {
    // Strip an http(s) gateway origin (`https://arweave.net/`, sandbox hosts, …).
    const origin = /^https?:\/\/[^/]+\//i.exec(s);
    if (origin) s = s.slice(origin[0].length);
  }
  // Keep only the first path segment (drop `/<path>` suffixes + any query/hash).
  return s.split(/[/?#]/)[0];
}

// --- low-level fetch primitives ---------------------------------------------

/** Sleep `ms`, rejecting early (AbortError) if `signal` fires. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Exponential back-off (ms) for serve-by-id retry `attempt` (0-based). */
function backoffMs(attempt: number): number {
  return Math.min(SERVE_BY_ID_BACKOFF_BASE_MS * 2 ** attempt, SERVE_BY_ID_BACKOFF_MAX_MS);
}

/** `fetch` bounded by a per-attempt timeout, honouring a caller `signal`. A
 *  timeout surfaces as a thrown Error; a caller abort propagates as AbortError. */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const callerSignal = init.signal ?? undefined;
  if (callerSignal?.aborted) throw new DOMException("Aborted", "AbortError");

  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const onCallerAbort = () => ctl.abort();
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } catch (err) {
    if (timedOut && !callerSignal?.aborted) throw new Error(`gateway timeout (${timeoutMs}ms): ${url}`);
    throw err;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

export interface FetchByIdOptions {
  /** Gateway base; defaults to the first `SERVE_BY_ID_GATEWAYS` entry. */
  gateway?: string;
  /** Max attempts before throwing; defaults to `SERVE_BY_ID_MAX_ATTEMPTS`. */
  maxAttempts?: number;
  /** Caller cancellation. */
  signal?: AbortSignal;
  /** Progress hook, called with the 0-based attempt index before each try. */
  onAttempt?: (attempt: number) => void;
}

/** Fetch a data item by id via the gateway's `/raw/<id>` endpoint — pure
 *  serve-by-id: no manifest-path resolution and no sandbox-subdomain redirect.
 *  Retries non-ok responses / network errors with exponential back-off, which
 *  is exactly what a serve-by-id gateway needs in the seconds after an upload
 *  (optimistic-cache warm-up 503s, rate-limit 429/503s). Throws an
 *  `AggregateError` once attempts are exhausted. */
export async function fetchByIdRaw(id: string, opts: FetchByIdOptions = {}): Promise<Response> {
  const gateway = opts.gateway ?? SERVE_BY_ID_GATEWAYS[0];
  const maxAttempts = opts.maxAttempts ?? SERVE_BY_ID_MAX_ATTEMPTS;
  const { signal } = opts;
  const url = `${gateway}/raw/${id}`;
  const errors: unknown[] = [];

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    opts.onAttempt?.(attempt);
    try {
      const res = await fetchWithTimeout(url, { signal, cache: "no-store" }, ARWEAVE_GATEWAY_TIMEOUT_MS);
      if (res.ok) return res;
      errors.push(new Error(`${url} -> HTTP ${res.status}`));
    } catch (err) {
      if (signal?.aborted) throw err instanceof Error ? err : new DOMException("Aborted", "AbortError");
      errors.push(err);
    }
    if (attempt < maxAttempts - 1) await sleep(backoffMs(attempt), signal);
  }
  throw new AggregateError(errors, `instant gateway exhausted (${maxAttempts} attempts): ${url}`);
}

// --- manifest resolution ----------------------------------------------------

/** Read-side view of an Arweave path manifest. The bytes are untrusted network
 *  JSON, so every field is optional here; mirrors the writer's
 *  `ArweavePathManifest` in `lib/publish/arweave-bundle.ts`. */
interface ParsedManifest {
  index?: { path?: string };
  paths?: Record<string, { id?: string } | undefined>;
}

/** Resolve a manifest path entirely client-side against ONE serve-by-id
 *  gateway: fetch the raw manifest JSON by id, look up the child id (the given
 *  path, or the manifest's `index.path` when none is given), then fetch that
 *  child by id. Both fetches hit the same `gateway`, since a fresh upload's
 *  manifest and children are only co-located in that gateway's optimistic
 *  cache. `fetchManifestContent` runs one of these per `SERVE_BY_ID_GATEWAYS`
 *  entry and races them. */
async function resolveViaServeById(
  manifestIdHex: `0x${string}`,
  pathInManifest: string | undefined,
  gateway: string,
  signal: AbortSignal,
): Promise<Response> {
  const manifestId = manifestIdToArweavePath(manifestIdHex);
  const manifestRes = await fetchByIdRaw(manifestId, { gateway, signal });
  const manifest = (await manifestRes.json()) as ParsedManifest;

  const pathKey = pathInManifest ?? manifest.index?.path;
  if (!pathKey) throw new Error(`manifest ${manifestId}: no index path`);
  const childId = manifest.paths?.[pathKey]?.id;
  if (!childId) throw new Error(`manifest ${manifestId}: no entry for "${pathKey}"`);

  return fetchByIdRaw(childId, { gateway, signal });
}

/** Resolve a manifest path the canonical way — `arweave.net/<manifestId>/<path>`,
 *  letting the gateway do manifest-path resolution. Definitive once a bundle
 *  has propagated; 404s for fresh uploads. Throws on non-ok. */
async function fetchSettledManifestPath(
  manifestIdHex: `0x${string}`,
  pathInManifest: string | undefined,
  signal: AbortSignal,
): Promise<Response> {
  const id = manifestIdToArweavePath(manifestIdHex);
  const suffix = pathInManifest ? `/${pathInManifest}` : "";
  const url = `${PRIMARY_ARWEAVE_GATEWAY}/${id}${suffix}`;
  const res = await fetchWithTimeout(url, { signal }, ARWEAVE_GATEWAY_TIMEOUT_MS);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res;
}

/** Fetch listing content by manifest id (optionally a path inside the path
 *  manifest), racing the settled (arweave.net manifest-path) leg against one
 *  client-side serve-by-id leg per `SERVE_BY_ID_GATEWAYS` entry. Returns the
 *  first `res.ok`. A caller `init.signal` abort cancels every leg and is
 *  propagated. Throws `AggregateError` if every leg fails. */
export async function fetchManifestContent(
  manifestIdHex: `0x${string}`,
  pathInManifest?: string,
  init?: RequestInit,
): Promise<Response> {
  const callerSignal = init?.signal ?? undefined;
  if (callerSignal?.aborted) throw new DOMException("Aborted", "AbortError");

  // All legs share one controller: aborting it in `finally` cancels every
  // in-flight loser at once. The winner is unaffected — `fetchWithTimeout`
  // already detached its response from this signal when its headers arrived.
  const ctl = new AbortController();
  const onCallerAbort = () => ctl.abort();
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

  // The settled (arweave.net manifest-path) leg, plus one client-side
  // serve-by-id leg per gateway. First `res.ok` wins.
  const legs: Promise<Response>[] = [
    fetchSettledManifestPath(manifestIdHex, pathInManifest, ctl.signal),
    ...SERVE_BY_ID_GATEWAYS.map((gateway) =>
      resolveViaServeById(manifestIdHex, pathInManifest, gateway, ctl.signal),
    ),
  ];

  try {
    // Promise.any resolves with the first FULFILLED leg (each rejects on
    // failure), or rejects with an AggregateError if every leg fails.
    return await Promise.any(legs);
  } finally {
    // Cancel the losers (no-op for the winner / already-aborted side). Late
    // rejections are absorbed by Promise.any's attached handlers.
    ctl.abort();
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

// --- typed content fetchers (call sites unchanged) --------------------------

export async function fetchMetaEvidence(
  manifestIdHex: `0x${string}`,
  init?: RequestInit
): Promise<MetaEvidence> {
  const res = await fetchManifestContent(manifestIdHex, undefined, init);
  // Sanitise the untrusted JSON (L7): cap every renderable field + coerce the
  // protocol fields to their types, mirroring `fetchEvidence` → `parseEvidence`.
  // `res.json()` still throws on a non-JSON body before we get here, so the
  // caller's manifest-presence check is unchanged. This closes the latent XSS —
  // today's sole caller discards the result, but a future raw render stays safe.
  return parseMetaEvidence(await res.json());
}

/** Resolve an ERC-1497 `Evidence` JSON from a stored `evidenceURI` (M23.9).
 *  Unlike `fetchMetaEvidence`, the URI points straight at a single JSON data
 *  item — the dispute write stores a full `https://arweave.net/<id>` item URL,
 *  NOT a `bytes32` path manifest — so this is pure serve-by-id (no manifest-path
 *  resolution; `manifestIdToArweavePath` / `fetchManifestContent` do not apply).
 *  Raced across `SERVE_BY_ID_GATEWAYS` for the same reason the manifest read is:
 *  turbo-gateway.com's optimistic cache resolves fresh evidence within seconds,
 *  arweave.net is the always-on fallback once it settles. First leg wins; the
 *  losers are aborted. Throws `AggregateError` if every gateway fails. */
export async function fetchEvidence(uri: string): Promise<Evidence> {
  const id = parseArweaveId(uri);
  if (!id) throw new Error(`fetchEvidence: no Arweave id in "${uri}"`);
  const ctl = new AbortController();
  try {
    const res = await Promise.any(
      SERVE_BY_ID_GATEWAYS.map((gateway) => fetchByIdRaw(id, { gateway, signal: ctl.signal }))
    );
    // Sanitise the untrusted JSON: cap lengths, drop a non-Arweave `fileURI`.
    // `res.json()` still THROWS on a non-JSON body BEFORE we get here, so
    // `readDisputeEvidence`'s catch keeps its raw-URI fallback for malformed
    // evidence — only valid JSON objects are sanitised.
    return parseEvidence(await res.json());
  } finally {
    ctl.abort();
  }
}

/** Resolve a publisher's profile manifest (M23.10) from the on-chain
 *  `bytes32 profileManifestId`. The pointer is the ANS-104 id of a SINGLE JSON
 *  data item (built with `signSingleDataItem`, not a 4-item path manifest), so —
 *  like `fetchEvidence` — this is pure serve-by-id: convert the `bytes32` to the
 *  base64url id (`manifestIdToArweavePath`), then race `fetchByIdRaw` across
 *  `SERVE_BY_ID_GATEWAYS` (turbo-gateway.com's optimistic cache resolves a fresh
 *  upload in seconds; arweave.net is the always-on fallback once it settles).
 *  First leg wins; the losers are aborted. Throws `AggregateError` if every
 *  gateway fails — the caller renders a graceful "couldn't load profile" fallback.
 *  The parsed JSON is sanitised through `parseProfileManifest` (untrusted network
 *  content: caps lengths, http(s)-only URLs) so the returned object is safe to
 *  render. Callers should skip this entirely when the pointer is `bytes32(0)`. */
export async function fetchProfileManifest(
  manifestIdHex: `0x${string}`
): Promise<ProfileManifest> {
  const id = manifestIdToArweavePath(manifestIdHex);
  const ctl = new AbortController();
  try {
    const res = await Promise.any(
      SERVE_BY_ID_GATEWAYS.map((gateway) => fetchByIdRaw(id, { gateway, signal: ctl.signal }))
    );
    return parseProfileManifest(await res.json());
  } finally {
    ctl.abort();
  }
}

export async function fetchPublicMd(
  manifestIdHex: `0x${string}`,
  init?: RequestInit
): Promise<string> {
  const res = await fetchManifestContent(manifestIdHex, PUBLIC_MD_FILENAME, init);
  return await res.text();
}

/** Fetch the encrypted `private.enc` blob (AES-128-GCM, IV-prefixed). The
 *  bytes are opaque without the AES key recovered via `userDecrypt`; see
 *  `lib/publish/recover-content.ts`. */
export async function fetchPrivateEnc(
  manifestIdHex: `0x${string}`,
  init?: RequestInit
): Promise<Uint8Array> {
  const res = await fetchManifestContent(manifestIdHex, PRIVATE_ENC_FILENAME, init);
  return new Uint8Array(await res.arrayBuffer());
}

/** True if the manifest (and its `index.path` target, metaEvidence.json) is
 *  retrievable from any gateway. M15 uses this to detect a "bricked" upload:
 *  the on-chain `Listing.manifestId` is always set, but the Arweave bundle is
 *  missing when the publisher's device died between `createListing` and the
 *  four-item Turbo upload. Since the manifest uploads LAST, a 200 here implies
 *  the whole bundle landed; an `AggregateError` (both strategies failed) means
 *  it didn't. A total gateway outage reads as `false` → at worst a spurious
 *  "Finish upload" CTA whose re-upload is idempotent (byte-identical ids). */
export async function manifestExists(manifestIdHex: `0x${string}`): Promise<boolean> {
  try {
    await fetchManifestContent(manifestIdHex);
    return true;
  } catch {
    return false;
  }
}
