// Arweave app-bundle deploy (M14; modernized for the M26.4 launch cutover).
//
// Walks Vite's `dist/` output, signs each emitted file as an ANS-104 data
// item with a deterministic Ethereum signer (RFC-6979), uploads the ones not
// yet on Arweave through Turbo, and assembles an `arweave/paths` manifest
// (version 0.2.0, `index` + `fallback` → index.html). The manifest id is the
// SPA's permanent URL at `https://arweave.net/<id>` — and, set as the ENS
// contenthash (`ar://<id>`), the site at `https://infodex.eth.limo`.
//
// Determinism / cheap re-deploys: arbundles' `EthereumSigner` uses RFC-6979,
// so identical `(privateKey, data, tags)` → identical signed bytes →
// identical data-item id. A rebuild re-derives the same ids for unchanged
// files; the presence check (Turbo status endpoint, gateway HEAD fallback)
// then short-circuits before any upload. The heavy chunks (fhe-sdk / turbo-sdk JS + the two
// FHE WASM blobs, ~10 MB) only change on dependency bumps, so routine
// re-deploys upload just the changed app chunks + a new manifest.
// ⚠ KEEP THE DEPLOY KEY — the dedupe only re-derives the same ids under the
// same key; a new key re-uploads everything.
//
// The `fallback` entry makes gateways serve index.html for unknown paths
// (e.g. `infodex.eth.limo/listings`); the app's strict hash-location hook
// then rewrites the path into `/#/listings` client-side.
//
// Env (process environment — no dotenv; see .env.example):
//   ARWEAVE_DEPLOY_PRIVATE_KEY  0x secp256k1 hex. Required.
//   ARWEAVE_DEPLOY_CHAIN_ID     1 (mainnet, default) or 11155111 (Sepolia).
//                               Selects the Turbo Payment Service that bills
//                               the upload. Mainnet is the live production
//                               service; the Sepolia one is DNS-dead (2026-07).
//   ARWEAVE_DEPLOY_PAYMENT_URL  Payment Service override — same escape hatch
//                               as VITE_TURBO_PAYMENT_URL in chain-config.ts.
//   ARWEAVE_DEPLOY_ETH_RPC      Ethereum RPC used by --top-up's funding tx.
//                               Defaults to the SDK's public endpoint.
//   ARWEAVE_DEPLOY_DIST         dist dir. Defaults to ./dist.
//   ARWEAVE_GATEWAY             gateway origin for HEAD dedupe checks.
//                               Defaults to https://arweave.net.
//
// Flags:
//   --dry-run   Sign + HEAD-check + print the cost quote and the projected
//               manifest id (deterministic, so it is knowable up front);
//               uploads nothing, spends nothing.
//   --top-up    If the Turbo credit balance can't cover the quote, convert
//               the deficit (+20% headroom) from the deploy key's ETH into
//               credits via the SDK's topUpWithTokens before uploading.
//   --yes       Skip the interactive top-up confirmation (required when
//               stdin is not a TTY).
//
// Invocation: `pnpm --filter ./packages/frontend run deploy:arweave [--dry-run]`.

import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { createInterface } from "node:readline/promises";

import { EthereumSigner, createData } from "@dha-team/arbundles";
import { TurboFactory } from "@ardrive/turbo-sdk/node";

const ARWEAVE_MANIFEST_CONTENT_TYPE = "application/x.arweave-manifest+json";
const ARWEAVE_MANIFEST_VERSION = "0.2.0";

// Payment Service endpoints — copied verbatim from
// `src/lib/chain-config.ts` (not imported because plain Node doesn't see the
// `@/` alias and importing across the boundary would drag in the whole
// frontend module graph — including `import.meta.env`). Update both files
// together if Turbo moves. The Sepolia entry dropped out of DNS in 2026-07
// (dangling CloudFront CNAME); it stays only as the testnet-billing option
// behind ARWEAVE_DEPLOY_PAYMENT_URL-less legacy runs.
const PAYMENT_BASE_BY_CHAIN: Record<number, string> = {
  1: "https://payment.ardrive.io",
  11155111: "https://payment.ardrive.dev",
};

// Upload-service /info — source of `freeUploadLimitBytes` (data items at or
// under the limit are subsidized and never bill the Payment Service). The
// fallback is deliberately a little UNDER the live value (~107,520) so an
// /info fetch failure over-funds rather than wrongly skipping payment —
// same rationale as `getFreeUploadLimitBytes` in src/lib/publish/turbo.ts.
const UPLOAD_SERVICE_URL = "https://upload.ardrive.io";
const UPLOAD_INFO_URL = `${UPLOAD_SERVICE_URL}/info`;
const FREE_UPLOAD_LIMIT_FALLBACK_BYTES = 100 * 1024;
const FREE_TIER_SAFETY_MARGIN_BYTES = 1024;

// Probe amount for winc→wei conversion (0.001 ETH in wei) — mirrors
// `wincToWei` in src/lib/publish/turbo.ts.
const WEI_PROBE = 10n ** 15n;

// Files that may appear under dist/ but must never ship in the manifest.
const SKIP_FILE_NAMES = new Set([".DS_Store"]);
const SKIP_FILE_SUFFIXES = [".map"];

const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
};

interface DeployAsset {
  readonly relPath: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

interface SignedAsset extends DeployAsset {
  readonly id: string;
  readonly signedBytes: Uint8Array;
}

interface CheckedAsset extends SignedAsset {
  readonly onGateway: boolean;
  readonly billable: boolean;
}

interface Flags {
  readonly dryRun: boolean;
  readonly topUp: boolean;
  readonly yes: boolean;
}

function parseFlags(argv: string[]): Flags {
  const known = new Set(["--dry-run", "--top-up", "--yes"]);
  for (const a of argv) {
    if (!known.has(a)) throw new Error(`deploy-arweave: unknown flag ${a}`);
  }
  const set = new Set(argv);
  return {
    dryRun: set.has("--dry-run"),
    topUp: set.has("--top-up"),
    yes: set.has("--yes"),
  };
}

function contentTypeFor(relPath: string): string {
  const dot = relPath.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = relPath.slice(dot).toLowerCase();
  return EXTENSION_CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function shouldSkip(name: string): boolean {
  if (SKIP_FILE_NAMES.has(name)) return true;
  return SKIP_FILE_SUFFIXES.some((s) => name.endsWith(s));
}

async function walk(root: string): Promise<DeployAsset[]> {
  const out: DeployAsset[] = [];
  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile() && !shouldSkip(entry.name)) {
        const bytes = new Uint8Array(await readFile(full));
        const rel = relative(root, full).split(sep).join("/");
        out.push({ relPath: rel, bytes, contentType: contentTypeFor(rel) });
      }
    }
  }
  await visit(root);
  // Sort for stable manifest key order (manifest id depends on JSON bytes).
  out.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return out;
}

// Escape hatch for data items WEDGED in arweave.net's indexing pipeline: the
// bundle L1 tx confirms on-chain and Turbo reports FINALIZED, but the item
// never becomes resolvable (GraphQL empty, /raw 404, eth.limo 500) while
// sibling items index within minutes (seen 2026-07-08 with the entry below).
// Re-uploading identical bytes is a no-op — same (key, data, tags) → same
// data-item id → Turbo dedupes to the stuck item. Adding a Deploy-Salt tag
// changes the id (fresh upload, fresh bundle, fresh indexing) while the
// payload, Content-Type, and manifest path stay identical. Keyed by exact
// relPath, so entries self-expire when the file's content-hash name rotates;
// prune dead entries whenever convenient.
const DEPLOY_SALTS: Record<string, string> = {
  "assets/provider-jsonrpc-BiQnAolg.js": "2026-07-08",
};

async function signAsset(asset: DeployAsset, signer: EthereumSigner): Promise<SignedAsset> {
  const salt = DEPLOY_SALTS[asset.relPath];
  const item = createData(asset.bytes, signer, {
    tags: [
      { name: "Content-Type", value: asset.contentType },
      ...(salt ? [{ name: "Deploy-Salt", value: salt }] : []),
    ],
  });
  await item.sign(signer);
  return {
    ...asset,
    id: item.id,
    signedBytes: new Uint8Array(item.getRaw()),
  };
}

// Presence check for the dedupe skip. The Turbo upload service's status
// endpoint is authoritative for anything uploaded through Turbo (200 =
// received/confirmed) and is immune to gateway propagation lag. The gateway
// HEAD stays as a fallback for items that reached Arweave by other routes —
// but note arweave.net 302-redirects EVERY /<id> to a per-id sandbox
// subdomain (even unknown ids) and the sandbox can 404 until the item
// propagates, so only a followed 2xx counts, never the bare redirect.
async function itemExists(gateway: string, id: string): Promise<boolean> {
  try {
    const status = await fetch(`${UPLOAD_SERVICE_URL}/v1/tx/${id}/status`);
    if (status.ok) return true;
  } catch {
    // fall through to the gateway check
  }
  try {
    const resp = await fetch(`${gateway}/${id}`, { method: "HEAD" });
    return resp.ok;
  } catch {
    return false;
  }
}

// Post-upload propagation gate. eth.limo resolves through arweave.net, which
// indexes Turbo bundles minutes-to-hours after upload — updating the ENS
// contenthash before every item is indexed serves a manifest whose
// sub-resources 500 through limo (2026-07-08: one straggler chunk broke the
// FHE SDK's dynamic-import graph on the live site while everything else
// worked). `/raw/<id>` is served directly (no per-id sandbox redirect), so a
// HEAD 200 there is a clean "indexed" signal. Non-fatal by design: on timeout
// the stragglers are printed and the ENS decision stays with the operator.
const INDEXING_POLL_MS = 15_000;
const INDEXING_WAIT_CAP_MS = 15 * 60_000;

async function rawIndexed(gateway: string, id: string): Promise<boolean> {
  try {
    const resp = await fetch(`${gateway}/raw/${id}`, { method: "HEAD", redirect: "follow" });
    return resp.ok;
  } catch {
    return false;
  }
}

async function waitForIndexing(
  gateway: string,
  items: ReadonlyArray<{ relPath: string; id: string }>
): Promise<void> {
  console.log("");
  console.log(`Waiting for ${gateway} to index all ${items.length} manifest items …`);
  const deadline = Date.now() + INDEXING_WAIT_CAP_MS;
  let pending = [...items];
  for (;;) {
    const indexed = await Promise.all(pending.map((it) => rawIndexed(gateway, it.id)));
    pending = pending.filter((_, i) => !indexed[i]);
    if (pending.length === 0) {
      console.log("  all items indexed — safe to update the ENS Content Hash.");
      return;
    }
    if (Date.now() >= deadline) break;
    console.log(
      `  still propagating: ${pending.length} item${pending.length === 1 ? "" : "s"} … ` +
        `(rechecking in ${INDEXING_POLL_MS / 1000}s)`
    );
    await sleep(INDEXING_POLL_MS);
  }
  console.log(`  ⚠ not yet indexed after ${INDEXING_WAIT_CAP_MS / 60_000} min:`);
  for (const it of pending) console.log(`    - ${it.relPath}  → ${gateway}/raw/${it.id}`);
  console.log(
    "  Wait until these return 200 before updating ENS — eth.limo will 500 on them until then."
  );
}

async function getFreeUploadLimitBytes(): Promise<number> {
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

type Turbo = ReturnType<typeof TurboFactory.authenticated>;

async function uploadAsset(asset: SignedAsset, turbo: Turbo): Promise<bigint> {
  const buf = Buffer.from(asset.signedBytes);
  const resp = await turbo.uploadSignedDataItem({
    dataItemStreamFactory: () => buf,
    dataItemSizeFactory: () => buf.length,
  });
  // `winc` is absent on some 2xx shapes — e.g. the "already received" reply
  // for a duplicate data-item id (identical bytes → identical id, like
  // icon-512.png vs avatar-512.png) and free-tier receipts.
  return BigInt(resp.winc ?? "0");
}

// Quote the winc cost of the billable (over-free-limit) uploads. Items at or
// under the free limit are subsidized by the upload service and are excluded
// from the quote entirely — mirroring `getCost` in src/lib/publish/turbo.ts.
async function quoteWinc(turbo: Turbo, billableSizes: number[]): Promise<bigint> {
  if (billableSizes.length === 0) return 0n;
  const costs = await turbo.getUploadCosts({ bytes: billableSizes });
  return costs.reduce((acc, c) => acc + BigInt(c.winc), 0n);
}

// Invert the Payment Service's ETH→winc rate to size a wei amount for a winc
// deficit (ceil-rounded so the funded credits always cover the target).
async function weiForWinc(turbo: Turbo, winc: bigint): Promise<bigint> {
  const probe = await turbo.getWincForToken({ tokenAmount: WEI_PROBE.toString() });
  const wincPerProbe = BigInt(probe.winc);
  if (wincPerProbe <= 0n) {
    throw new Error("deploy-arweave: Payment Service returned a zero ETH→winc rate");
  }
  return (winc * WEI_PROBE + wincPerProbe - 1n) / wincPerProbe;
}

async function confirmTopUp(flags: Flags, prompt: string): Promise<boolean> {
  if (flags.yes) return true;
  if (!process.stdin.isTTY) {
    console.error(
      "deploy-arweave: stdin is not a TTY — pass --yes to authorize the top-up non-interactively"
    );
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${prompt} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

async function getBalanceWinc(turbo: Turbo): Promise<bigint> {
  const balance = await turbo.getBalance();
  return BigInt(balance.winc);
}

function formatEth(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, "0").slice(0, 8);
  return `${whole.toString()}.${frac}`;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Convert the winc deficit (+20% headroom against rate drift) from the deploy
// key's ETH into Turbo credits, then wait for the Payment Service to credit
// the balance. topUpWithTokens broadcasts the L1 tx from the deploy key and
// registers it with the Payment Service; crediting lands after confirmations.
async function topUpDeficit(turbo: Turbo, deficitWinc: bigint, targetWinc: bigint): Promise<void> {
  const wei = await weiForWinc(turbo, (deficitWinc * 120n) / 100n);
  console.log(`Topping up ${formatEth(wei)} ETH → Turbo credits …`);
  const fund = await turbo.topUpWithTokens({ tokenAmount: wei.toString() });
  console.log(`  funding tx: ${fund.id}${fund.status ? `  (${fund.status})` : ""}`);

  const deadline = Date.now() + 10 * 60 * 1000;
  for (;;) {
    const balance = await getBalanceWinc(turbo);
    if (balance >= targetWinc) {
      console.log(`  credited. balance: ${balance.toString()} winc`);
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        "deploy-arweave: top-up sent but credits have not landed after 10 min — " +
          "the Payment Service credits after L1 confirmations; re-run WITHOUT --top-up shortly"
      );
    }
    console.log(`  waiting for credits … (balance ${balance.toString()} winc)`);
    await sleep(15_000);
  }
}

function buildAppManifest(assets: SignedAsset[]): Uint8Array {
  const paths: Record<string, { id: string }> = {};
  // Sorted relPaths in walk(); preserve order in the serialized JSON so the
  // manifest bytes (and therefore its data-item id) are deterministic for
  // unchanged builds.
  for (const a of assets) paths[a.relPath] = { id: a.id };
  const index = paths["index.html"];
  if (!index) {
    throw new Error("deploy-arweave: dist/ is missing index.html");
  }
  const manifest = {
    manifest: "arweave/paths",
    version: ARWEAVE_MANIFEST_VERSION,
    index: { path: "index.html" },
    // Unknown paths (e.g. /listings deep links) resolve to the SPA instead of
    // a gateway 404; useStrictHashLocation then rewrites them to /#/… .
    fallback: { id: index.id },
    paths,
  };
  return new TextEncoder().encode(JSON.stringify(manifest));
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));

  const privateKey = process.env.ARWEAVE_DEPLOY_PRIVATE_KEY;
  if (!privateKey || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error(
      "deploy-arweave: ARWEAVE_DEPLOY_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string"
    );
  }
  const chainId = Number(process.env.ARWEAVE_DEPLOY_CHAIN_ID ?? "1");
  const paymentBase = process.env.ARWEAVE_DEPLOY_PAYMENT_URL ?? PAYMENT_BASE_BY_CHAIN[chainId];
  if (!paymentBase) {
    throw new Error(
      `deploy-arweave: chainId ${chainId} has no Turbo Payment Service URL configured`
    );
  }
  const distDir = process.env.ARWEAVE_DEPLOY_DIST ?? "./dist";
  const gateway = process.env.ARWEAVE_GATEWAY ?? "https://arweave.net";
  const ethRpc = process.env.ARWEAVE_DEPLOY_ETH_RPC;

  // Sanity-check the dist dir exists.
  try {
    const s = await stat(distDir);
    if (!s.isDirectory()) throw new Error("not a directory");
  } catch {
    throw new Error(`deploy-arweave: dist dir not found at ${distDir}. Run \`pnpm build\` first.`);
  }

  const signer = new EthereumSigner(privateKey);
  const turbo = TurboFactory.authenticated({
    privateKey,
    token: "ethereum",
    paymentServiceConfig: { url: paymentBase },
    ...(ethRpc ? { gatewayUrl: ethRpc } : {}),
  });

  console.log(`Scanning ${distDir} …`);
  const assets = await walk(distDir);
  if (assets.length === 0) {
    throw new Error(`deploy-arweave: ${distDir} is empty`);
  }
  console.log(`Found ${assets.length} files. Signing …`);

  const signed: SignedAsset[] = [];
  for (const a of assets) signed.push(await signAsset(a, signer));

  // The manifest is derivable up front: its paths only reference the (already
  // deterministic) asset ids, so the projected manifest id is exact even in
  // --dry-run.
  const signedManifest = await signAsset(
    {
      relPath: "__app_manifest__",
      bytes: buildAppManifest(signed),
      contentType: ARWEAVE_MANIFEST_CONTENT_TYPE,
    },
    signer
  );

  console.log(`Checking ${gateway} for already-uploaded items …`);
  const freeGate = (await getFreeUploadLimitBytes()) - FREE_TIER_SAFETY_MARGIN_BYTES;
  const checked: CheckedAsset[] = await Promise.all(
    [...signed, signedManifest].map(async (a) => ({
      ...a,
      onGateway: await itemExists(gateway, a.id),
      billable: a.signedBytes.length > freeGate,
    }))
  );
  const missing = checked.filter((a) => !a.onGateway);
  const billableMissing = missing.filter((a) => a.billable);

  const quote = await quoteWinc(
    turbo,
    billableMissing.map((a) => a.signedBytes.length)
  );
  const balance = await getBalanceWinc(turbo);

  console.log("");
  for (const a of checked) {
    const status = a.onGateway ? "cached  " : a.billable ? "billable" : "free    ";
    console.log(`  ${status}  ${a.relPath}  (${a.signedBytes.length} bytes)  → ${a.id}`);
  }
  console.log("");
  console.log(`  to upload: ${missing.length}/${checked.length} items`);
  console.log(`  billable:  ${billableMissing.length} items ≈ ${quote.toString()} winc`);
  if (quote > 0n) {
    console.log(`             ≈ ${formatEth(await weiForWinc(turbo, quote))} ETH at current rate`);
  }
  console.log(`  balance:   ${balance.toString()} winc`);
  console.log(`  projected appManifestId: ${signedManifest.id}`);
  console.log(`  projected url:           ${gateway}/${signedManifest.id}`);

  if (flags.dryRun) {
    console.log("");
    console.log("--dry-run: nothing uploaded, nothing spent.");
    return;
  }

  if (quote > balance) {
    const deficit = quote - balance;
    if (!flags.topUp) {
      const wei = await weiForWinc(turbo, (deficit * 120n) / 100n);
      throw new Error(
        `deploy-arweave: Turbo balance short by ${deficit.toString()} winc. ` +
          `Fund the deploy address with ~${formatEth(wei)} ETH (plus gas for one L1 tx) ` +
          `and re-run with --top-up, or buy credits for it out-of-band.`
      );
    }
    const wei = await weiForWinc(turbo, (deficit * 120n) / 100n);
    const ok = await confirmTopUp(
      flags,
      `Convert ~${formatEth(wei)} ETH from the deploy key into Turbo credits?`
    );
    if (!ok) throw new Error("deploy-arweave: top-up declined; aborting before any spend");
    await topUpDeficit(turbo, deficit, quote);
  }

  let uploadedCount = 0;
  let totalWinc = 0n;
  for (const a of missing) {
    totalWinc += await uploadAsset(a, turbo);
    uploadedCount++;
    console.log(`  + ${a.relPath}  (${a.signedBytes.length} bytes)  → ${a.id}`);
  }

  console.log("");
  console.log("=== Deploy summary ===");
  console.log(`  uploaded:  ${uploadedCount} item${uploadedCount === 1 ? "" : "s"}`);
  console.log(`  cached:    ${checked.length - missing.length}`);
  console.log(`  winc:      ${totalWinc.toString()}`);
  console.log(`  appManifestId:  ${signedManifest.id}`);
  console.log(`  url:            ${gateway}/${signedManifest.id}`);
  console.log("");
  console.log(`  ENS Content Hash record for infodex.eth:  ar://${signedManifest.id}`);

  await waitForIndexing(
    gateway,
    checked.map(({ relPath, id }) => ({ relPath, id }))
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
