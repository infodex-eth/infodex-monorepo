// Arweave content gateways and their distinct retrieval roles.
//
// Resolving a freshly-published listing has two very different timing profiles,
// and historically the app bet "instant access" on a SINGLE gateway
// (turbo-gateway.com). That gateway is a single point of failure: when its data
// path is degraded (its `/ar-io/info` stays 200 while `/raw/<id>` 503s or times
// out — observed live on 2026-05-30) a fresh upload has no working read path and
// the listing is dead for the whole propagation window. So we race serve-by-id
// across EVERY gateway in `SERVE_BY_ID_GATEWAYS`, not just one.
//
// Two retrieval styles, still distinct:
//
// - **Manifest-path resolution** (`<gateway>/<manifestId>/public.md`): the
//   gateway indexes + unbundles the ANS-104 bundle and resolves the path
//   server-side. `arweave.net` (PRIMARY) does this; it's canonical and matches
//   the on-chain `metaEvidenceURI`. The catch: indexing/unbundling a fresh
//   bundle lags minutes-to-hours, so a just-published listing 404s here until it
//   propagates.
//
// - **Serve-by-id** (`<gateway>/raw/<id>`): pure by-id retrieval, no manifest
//   resolution and no sandbox-subdomain redirect. The read side resolves a
//   manifest client-side over this (fetch manifest JSON by id, parse, fetch the
//   child by id). Two gateways serve this:
//     * `turbo-gateway.com` — ardrive's ar.io gateway paired with the Turbo
//       bundler (`/ar-io/info` reports `ans104UnbundleFilter:{never}` +
//       `ans104IndexFilter:{never}`). It serves only what its bundler recently
//       uploaded, straight from the optimistic cache — so it's the only gateway
//       that resolves a fresh upload within SECONDS, when it's healthy. Right
//       after an upload it may 503 (cache warming) or 429/503 (rate-limited);
//       those are expected and retried, not failure.
//     * `arweave.net` — also an ar.io gateway, and it ALSO serves `/raw/<id>`
//       directly (200, correct Content-Type, no redirect — verified). Not
//       instant (tracks arweave.net's own unbundling), but it's the always-on
//       fallback for when turbo-gateway.com is down.
//
// The read side (see `fetch.ts`) races all of these: the PRIMARY manifest-path
// leg (definitive once settled) against one client-side serve-by-id leg per
// `SERVE_BY_ID_GATEWAYS` entry (fast for fresh / resilient to a single gateway
// outage). First `res.ok` wins; the losers are aborted.
//
// Gateways are NOT chain-specific — the base64url manifest id resolves the same
// on every network — so this lives here rather than in `chain-config.ts`'s
// `featuresFor(chainId)`.

/** Canonical gateway. Used for display-only links (hrefs the user clicks),
 *  matches the on-chain `metaEvidenceURI`, and is the "settled" leg that
 *  resolves ANS-104 manifest paths once a bundle has propagated. */
export const PRIMARY_ARWEAVE_GATEWAY = "https://arweave.net";

/** Gateways that serve content by id (`/raw/<id>`), raced together so a single
 *  one being down no longer breaks reads. Order is intent, not priority (they
 *  race): turbo-gateway.com is the bundler's optimistic cache (instant for fresh
 *  uploads when healthy); arweave.net is the always-on fallback that also serves
 *  `/raw/<id>`. Other ar.io gateways (permagate.io, ar-io.dev) were probed on
 *  2026-05-30 and returned `000`/`502` for fresh items, so they're intentionally
 *  omitted — add more here once they prove reliable. */
export const SERVE_BY_ID_GATEWAYS = ["https://turbo-gateway.com", "https://arweave.net"] as const;

/** The Turbo bundler's ar.io gateway (= `SERVE_BY_ID_GATEWAYS[0]`). Single-sourced
 *  here so the court's instant evidence link — `${TURBO_GATEWAY}/raw/<id>`, which
 *  resolves within seconds of an upload while the canonical `arweave.net` link
 *  still 404s during the propagation window — points at the same host the read
 *  race already uses. */
export const TURBO_GATEWAY = SERVE_BY_ID_GATEWAYS[0];

/** Per-attempt fetch timeout (ms) before a gateway request is aborted. Bounds
 *  a hung gateway so the raced legs still get a chance.
 *  From my tests: immediately after an upload resolves in under 8s. */
export const ARWEAVE_GATEWAY_TIMEOUT_MS = 8000;

/** How many times a serve-by-id request is retried before giving up. Covers the
 *  post-upload window where the optimistic cache is still warming (503) or the
 *  request is rate-limited (429/503). Kept low (was 7) so a permanently-missing
 *  id — e.g. a seeded listing whose bundle was never uploaded — costs at most
 *  `attempts × gateways` 404s per probe rather than a long backoff storm;
 *  callers needing more patience pass `maxAttempts` explicitly. */
export const SERVE_BY_ID_MAX_ATTEMPTS = 3;

/** Base back-off (ms) between serve-by-id retries; doubles each attempt, capped
 *  at `SERVE_BY_ID_BACKOFF_MAX_MS`. A back-off (vs a fixed poll) keeps us off the
 *  gateway's per-IP rate limiter. */
export const SERVE_BY_ID_BACKOFF_BASE_MS = 300;

/** Upper bound (ms) on a single serve-by-id retry back-off. */
export const SERVE_BY_ID_BACKOFF_MAX_MS = 2500;

/** Hosts the serve-by-id gateways live on, derived from `SERVE_BY_ID_GATEWAYS`
 *  so the permaweb host list is single-sourced off that constant. */
const PERMAWEB_HOSTS = SERVE_BY_ID_GATEWAYS.map((g) => new URL(g).host);

/** True if `url` points at Arweave permaweb content this app should resolve via
 *  the gateway race (e.g. `<ArweaveImage>`) and accept as a profile image,
 *  rather than load as a plain third-party `<img src>`. Matches the serve-by-id
 *  gateway hosts + their sandbox subdomains (`*.arweave.net`) and the `ar://`
 *  scheme; anything else (a pasted IPFS/CDN/host URL) is treated as a direct
 *  link. Never throws. Lives here (not `fetch.ts`) so `lib/profile/manifest.ts`
 *  can import it without the fetch.ts↔manifest.ts cycle. */
export function isPermawebUrl(url: string): boolean {
  const s = url.trim();
  if (/^ar:\/\//i.test(s)) return true;
  let host: string;
  try {
    host = new URL(s).host.toLowerCase();
  } catch {
    return false;
  }
  return PERMAWEB_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}
