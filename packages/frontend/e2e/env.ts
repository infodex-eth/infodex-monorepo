// e2e environment + gating (M16.2).
//
// The Playwright suite drives a LIVE short-window Sepolia stack (deployed +
// exported by M16.1), so it never runs by default. Two gates apply:
//
//   1. The opt-in flag `E2E_SEPOLIA=1` — keeps the suite off in normal CI /
//      local `pnpm test` runs (those are vitest-only, under `src/**`).
//   2. Per-role private keys — a run with the flag set but keys absent skips
//      cleanly (no crash) via `test.skip(...)` in the specs.
//
// `playwright.config.ts` only spins up the `pnpm dev` webServer when
// `SHOULD_START_SERVER` is true (flag + publisher key), so a no-key run is a
// fast, clean, server-less skip.

import { fallback, http, type Transport } from "viem";
import { sepolia } from "viem/chains";
import * as dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// Load e2e secrets from .env.local (gitignored via *.local) into process.env before the reads
// below. Resolved relative to THIS file (not cwd), checking the e2e dir first then the package
// root, so the file can sit next to the harness (e2e/.env.local) or at packages/frontend/.
// Inline / shell-exported vars still win (dotenv does not override).
const envDir = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: [resolve(envDir, ".env.local"), resolve(envDir, "..", ".env.local")] });

export type Role = "publisher" | "buyer" | "admin" | "ai1" | "ai2";

/** Per-role private-key env var names. The publisher is the only role the
 *  smoke test needs; the court roles (admin/ai1/ai2) and the buyer are
 *  consumed by M16.3 / M16.4 and gated per-test via `hasRole`. */
export const PK_ENV: Record<Role, string> = {
  publisher: "E2E_PUBLISHER_PK",
  buyer: "E2E_BUYER_PK",
  admin: "E2E_ADMIN_PK",
  ai1: "E2E_AI1_PK",
  ai2: "E2E_AI2_PK",
};

export const E2E_CHAIN = sepolia;
export const E2E_CHAIN_ID: number = sepolia.id; // 11155111
/** `localStorage.selectedChain` literal the app maps to viem's `sepolia`. */
export const SELECTED_CHAIN = "sepolia" as const;

/** Sepolia RPC the injected wallet uses to broadcast txs (M16.3/M16.4 funding
 *  tx) and the public client uses for on-chain assertions. Overridable so a
 *  funded/private endpoint can replace the rate-limited public default. The
 *  smoke test barely touches it (the burner path is pure signing). */
export const E2E_RPC_URL =
  process.env.E2E_SEPOLIA_RPC_URL?.trim() || "https://ethereum-sepolia-rpc.publicnode.com";

/** Additional public Sepolia endpoints the harness fails over to when the
 *  primary (`E2E_RPC_URL`, typically the keyed OnFinality endpoint) rate-limits
 *  (429) or drops (DNS). The court-ui read volume — tight on-chain polls AND the
 *  app's block-watcher/getLogs on the SAME endpoint — sustained-429'd a single
 *  key mid-case (live-run-discovered, M16.4), which `retries: 1` could not
 *  absorb (both attempts hit it). Override with comma-separated
 *  `E2E_SEPOLIA_RPC_FALLBACKS`. */
const FALLBACK_RPC_DEFAULTS = [
  "https://ethereum-sepolia-rpc.publicnode.com",
  "https://sepolia.drpc.org",
  "https://1rpc.io/sepolia",
];

/** Primary endpoint first, then de-duplicated public fallbacks. */
export function e2eRpcUrls(): string[] {
  const override = process.env.E2E_SEPOLIA_RPC_FALLBACKS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const fallbacks = override?.length ? override : FALLBACK_RPC_DEFAULTS;
  return [E2E_RPC_URL, ...fallbacks.filter((u) => u !== E2E_RPC_URL)];
}

/** Resilient viem transport shared by the harness public + wallet clients: a
 *  `fallback` that keeps `E2E_RPC_URL` primary (happy path is identical to the
 *  prior bare `http(E2E_RPC_URL)`) and rotates to the next endpoint on error,
 *  so a sustained 429 on one endpoint no longer hard-fails a read mid-case.
 *  `retryCount: 0` per endpoint = rotate immediately rather than backing off on
 *  the rate-limited one; the fallback's own default retry covers a chain-wide
 *  blip. */
export function e2eTransport(): Transport {
  return fallback(e2eRpcUrls().map((url) => http(url, { retryCount: 0, timeout: 15_000 })));
}

/** Where the Vite dev server (and the spec navigations) live. The webServer
 *  `url` Playwright polls must match. */
export const BASE_URL = process.env.E2E_BASE_URL?.trim() || "http://localhost:5173";

/** Master opt-in. The suite is inert unless this is exactly "1". */
export const E2E_ENABLED = process.env.E2E_SEPOLIA === "1";

function normalizePk(raw: string | undefined): `0x${string}` | undefined {
  if (!raw) return undefined;
  const t = raw.trim();
  if (!t) return undefined;
  const hex = t.startsWith("0x") ? t : `0x${t}`;
  return /^0x[0-9a-fA-F]{64}$/.test(hex) ? (hex as `0x${string}`) : undefined;
}

/** The validated 32-byte key for `role`, or undefined if unset/malformed. */
export function pkFor(role: Role): `0x${string}` | undefined {
  return normalizePk(process.env[PK_ENV[role]]);
}

export function hasRole(role: Role): boolean {
  return pkFor(role) !== undefined;
}

/** Throwing accessor for fixtures — only reached after `hasRole` gating, so a
 *  throw here is a genuine misconfiguration, not the skip path. */
export function requirePk(role: Role): `0x${string}` {
  const pk = pkFor(role);
  if (!pk) {
    throw new Error(
      `Missing/invalid ${PK_ENV[role]} — set a 32-byte hex private key for the "${role}" role.`,
    );
  }
  return pk;
}

/** Smoke test (and the webServer) require only the publisher. */
export const SMOKE_READY = E2E_ENABLED && hasRole("publisher");
/** Gate the `pnpm dev` webServer so a no-key run never even boots Vite. The
 *  M16.3 case suites all need the publisher (every flow starts from a real
 *  listing), so the publisher key is the single server-gate even when a spec
 *  also needs the buyer/court roles. */
export const SHOULD_START_SERVER = SMOKE_READY;

/** Multi-role gate for the M16.3/M16.4 case suites. True only when the opt-in
 *  flag is set AND every named role has a valid key — so a partial-key run
 *  skips the specs it can't satisfy instead of failing. */
export function rolesReady(...roles: Role[]): boolean {
  return E2E_ENABLED && roles.every(hasRole);
}

/** Human-readable skip reason for `rolesReady(...)`, naming the missing keys. */
export function rolesSkipReason(...roles: Role[]): string {
  if (!E2E_ENABLED) return E2E_SKIP_REASON;
  const missing = roles.filter((r) => !hasRole(r)).map((r) => PK_ENV[r]);
  return missing.length
    ? `Missing/invalid role key(s): ${missing.join(", ")} — see e2e/README.md`
    : E2E_SKIP_REASON;
}

/** Human-readable skip reason, surfaced by `test.skip(...)`. */
export const E2E_SKIP_REASON = !E2E_ENABLED
  ? "E2E_SEPOLIA != 1 — opt in with E2E_SEPOLIA=1 to run the Sepolia e2e suite (see e2e/README.md)"
  : "E2E_PUBLISHER_PK missing/invalid — provide the role private keys (see e2e/README.md)";
