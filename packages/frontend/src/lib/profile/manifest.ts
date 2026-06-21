// Publisher profile manifest (M23.10).
//
// The `/user/:address` page renders an off-chain profile (display name, bio,
// avatar, backdrop, links) pointed at by the on-chain `Publisher.profileManifestId`
// (`bytes32`, M23.1). The pointer is modelled exactly like `Listing.manifestId`:
// the `bytes32` is the ANS-104 data-item id of a SINGLE JSON item (built with the
// lower-level `signSingleDataItem`, NOT the listing's 4-item `buildSignedBundle`),
// so the read side resolves it by id via the serve-by-id gateway race
// (`fetchProfileManifest` in `lib/arweave/fetch.ts`) rather than path-manifest
// resolution.
//
// The bytes are UNTRUSTED network JSON that any viewer fetches, and a malicious
// publisher could embed `javascript:`/`data:` URLs to attack viewers — so
// `parseProfileManifest` is the single sanitiser: it caps lengths and passes
// every URL through `safeHttpUrl` (http/https only). Both the read path (after
// `res.json()`) and the write path (`buildProfileManifest` from the owner's own
// form) funnel through it, so the rendered object is always safe and the
// serialised bytes are deterministic (fixed field order, `undefined` omitted).

export const PROFILE_MANIFEST_VERSION = 1 as const;

/** A single labelled external link on the profile. */
export interface ProfileLink {
  readonly label: string;
  readonly url: string;
}

/** Sanitised publisher profile. Every field is optional — a profile may carry
 *  just a bio, just links, etc. URLs are guaranteed http(s) post-parse. */
export interface ProfileManifest {
  readonly v: typeof PROFILE_MANIFEST_VERSION;
  readonly displayName?: string;
  readonly bio?: string;
  readonly avatarUrl?: string;
  readonly backdropUrl?: string;
  readonly links?: readonly ProfileLink[];
}

/** Raw, pre-sanitisation profile fields (the edit form's shape). */
export interface ProfileManifestInput {
  displayName?: string;
  bio?: string;
  avatarUrl?: string;
  backdropUrl?: string;
  links?: { label?: string; url?: string }[];
}

const MAX = {
  displayName: 80,
  bio: 2000,
  linkLabel: 80,
  links: 20,
} as const;

/** Accept a string only if it parses as an `http:`/`https:` URL, returning the
 *  normalised form; otherwise `undefined`. Rejects `javascript:`, `data:`,
 *  `ar://`, relative paths, and anything non-string — the one defence between an
 *  attacker-controlled manifest and a viewer's `<img src>` / `<a href>`. */
export function safeHttpUrl(u: unknown): string | undefined {
  if (typeof u !== "string") return undefined;
  const s = u.trim();
  if (!s) return undefined;
  try {
    const url = new URL(s);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function cappedString(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s ? s.slice(0, max) : undefined;
}

function parseLinks(v: unknown): readonly ProfileLink[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ProfileLink[] = [];
  for (const raw of v) {
    if (out.length >= MAX.links) break;
    const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const url = safeHttpUrl(o.url);
    if (!url) continue; // a link with no safe URL is useless — drop it
    out.push({ label: cappedString(o.label, MAX.linkLabel) ?? url, url });
  }
  return out.length ? out : undefined;
}

/** Sanitise an untrusted object (network JSON or the owner's form) into a safe,
 *  deterministically-serialisable `ProfileManifest`. Unknown fields are dropped;
 *  unsafe URLs become `undefined`; over-long strings are capped. Total fault
 *  tolerance: a `null`/garbage input yields an empty-but-valid manifest. */
export function parseProfileManifest(raw: unknown): ProfileManifest {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    v: PROFILE_MANIFEST_VERSION,
    displayName: cappedString(o.displayName, MAX.displayName),
    bio: cappedString(o.bio, MAX.bio),
    avatarUrl: safeHttpUrl(o.avatarUrl),
    backdropUrl: safeHttpUrl(o.backdropUrl),
    links: parseLinks(o.links),
  };
}

/** Build a manifest from the edit form. Reuses `parseProfileManifest` so the
 *  owner's own input is normalised/sanitised identically to fetched content. */
export function buildProfileManifest(input: ProfileManifestInput): ProfileManifest {
  return parseProfileManifest(input);
}

/** Whether a manifest carries any renderable content — gates "no profile yet"
 *  vs a real header even when the on-chain pointer is set. */
export function isEmptyProfile(m: ProfileManifest): boolean {
  return !m.displayName && !m.bio && !m.avatarUrl && !m.backdropUrl && !(m.links && m.links.length);
}

/** Serialise to the exact UTF-8 bytes the ANS-104 data item is signed from.
 *  `JSON.stringify` preserves the fixed field order above and omits `undefined`,
 *  so identical inputs serialise byte-identically (mirrors `metaEvidenceToBytes`). */
export function profileManifestToBytes(m: ProfileManifest): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(m));
}
