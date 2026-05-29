// Arweave app-bundle deploy (M14).
//
// Walks Vite's `dist/` output, signs each emitted file as an ANS-104 data
// item with a deterministic Ethereum signer (RFC-6979), uploads it through
// Turbo (skipping items already on Arweave), and assembles an app manifest
// whose `index.path = "index.html"`. The manifest's id is the SPA's
// permanent URL at `https://arweave.net/<id>`.
//
// Determinism: arbundles' `EthereumSigner` uses RFC-6979, so identical
// `(privateKey, data, tags)` → identical signed bytes → identical
// data-item id. A no-op rebuild re-derives the same ids; the HEAD check
// against `arweave.net/<id>` then short-circuits before any Turbo call,
// so unchanged chunks cost zero winc on re-deploy.
//
// Env:
//   ARWEAVE_DEPLOY_PRIVATE_KEY  0x-prefixed secp256k1 hex. Required.
//   ARWEAVE_DEPLOY_CHAIN_ID     11155111 (Sepolia, default) or 1 (mainnet).
//   ARWEAVE_DEPLOY_DIST         dist dir. Defaults to ./dist.
//   ARWEAVE_GATEWAY             gateway origin. Defaults to https://arweave.net.
//
// Invocation: `pnpm --filter ./packages/frontend run deploy:arweave`.
//
// =============================================================================
//
// What is this:
//
// ⏺ scripts/deploy-arweave.ts is the M14 app-bundle Arweave deploy script — a Node ESM tool run via tsx. It uploads the built frontend SPA
//   (packages/frontend/dist/) to Arweave as a single self-contained app manifest, so the whole SPA is reachable at
//   https://arweave.net/<appManifestId>.
//
//   What it does, step by step:
//
//   1. Reads ARWEAVE_DEPLOY_PRIVATE_KEY from env (plus optional ARWEAVE_DEPLOY_CHAIN_ID for which Turbo Payment Service to bill against — Sepolia
//    default, mainnet supported).
//   2. Walks dist/ recursively, building a sorted list of {relPath, bytes, contentType} (sorted so the resulting manifest bytes are
//   deterministic).
//   3. For each file: signs it as an ANS-104 data item using arbundles' Node EthereumSigner (RFC-6979 → byte-deterministic, same property M8's
//   browser-side buildSignedBundle relies on).
//   4. Before paying Turbo to upload, HEADs https://arweave.net/<id> — if a 200 comes back, the bytes are already on Arweave and we skip the
//   upload entirely. This is what makes re-deploys cheap: a no-op rebuild signs the same bytes → same ids → every asset is found on the gateway →
//    0 winc spent.
//   5. New assets get uploaded via @ardrive/turbo-sdk/node's authenticated client.
//   6. Builds an Arweave path manifest JSON: {manifest: "arweave/paths", version: "0.2.0", index: {path: "index.html"}, paths: {<relPath>: {id:
//   <base64url>}, ...}}. The index.path field makes arweave.net/<manifestId> resolve at the root to index.html, so visitors hit a normal SPA URL.
//   7. Signs + uploads the manifest. Prints appManifestId + the public URL + summary (N uploaded, M cached, X winc spent).
//
//   Why it exists:
//
//   M6 switched the Vite build from single-file to multi-chunk (the FHE relayer SDK and Turbo SDK are huge and shouldn't ship on non-publish
//   pages). That broke the old "one file, deploy as a single ANS-104 data item" deploy story. M14's scope explicitly called out this gap —
//   index.html, assets/index-*.js, fhe-sdk-*.js, turbo-sdk-*.js, the two WASM blobs, and workerHelpers-*.js now have to be uploaded individually
//   and stitched together via an app manifest. The script does exactly that.
//
//   Invocation: pnpm --filter ./packages/frontend run deploy:arweave (which runs tsx scripts/deploy-arweave.ts).
//
//   Note: the script is not what publishes individual listings — that's the per-listing four-item upload driven by runUploads / resumeUpload in
//   src/lib/publish/upload.ts. This script is for shipping the frontend itself to the permaweb so users can load it from arweave.net/<id> instead
//    of a centralized host.

import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { EthereumSigner, createData } from "@dha-team/arbundles";
import { TurboFactory } from "@ardrive/turbo-sdk/node";

const ARWEAVE_MANIFEST_CONTENT_TYPE = "application/x.arweave-manifest+json";
const ARWEAVE_MANIFEST_VERSION = "0.2.0";

// Payment Service endpoints — copied verbatim from
// `src/lib/chain-config.ts` (not imported because plain Node doesn't see the
// `@/` alias and importing across the boundary would drag in the whole
// frontend module graph). Update both files together if Turbo moves.
const PAYMENT_BASE_BY_CHAIN: Record<number, string> = {
  1: "https://payment.ardrive.io",
  11155111: "https://payment.ardrive.dev",
};

const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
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

function contentTypeFor(relPath: string): string {
  const dot = relPath.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = relPath.slice(dot).toLowerCase();
  return EXTENSION_CONTENT_TYPES[ext] ?? "application/octet-stream";
}

async function walk(root: string): Promise<DeployAsset[]> {
  const out: DeployAsset[] = [];
  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile()) {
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

async function signAsset(asset: DeployAsset, signer: EthereumSigner): Promise<SignedAsset> {
  const item = createData(asset.bytes, signer, {
    tags: [{ name: "Content-Type", value: asset.contentType }],
  });
  await item.sign(signer);
  return {
    ...asset,
    id: item.id,
    signedBytes: new Uint8Array(item.getRaw()),
  };
}

async function existsOnGateway(gateway: string, id: string): Promise<boolean> {
  try {
    const resp = await fetch(`${gateway}/${id}`, { method: "HEAD" });
    return resp.ok;
  } catch {
    return false;
  }
}

async function uploadIfMissing(
  asset: SignedAsset,
  turbo: ReturnType<typeof TurboFactory.authenticated>,
  gateway: string
): Promise<{ uploaded: boolean; winc: string }> {
  if (await existsOnGateway(gateway, asset.id)) {
    return { uploaded: false, winc: "0" };
  }
  const buf = Buffer.from(asset.signedBytes);
  const resp = await turbo.uploadSignedDataItem({
    dataItemStreamFactory: () => buf,
    dataItemSizeFactory: () => buf.length,
  });
  return { uploaded: true, winc: resp.winc };
}

function buildAppManifest(assets: SignedAsset[]): {
  json: Uint8Array;
  preview: Record<string, { id: string }>;
} {
  const paths: Record<string, { id: string }> = {};
  // Sorted relPaths in walk(); preserve order in the serialized JSON so the
  // manifest bytes (and therefore its data-item id) are deterministic for
  // unchanged builds.
  for (const a of assets) paths[a.relPath] = { id: a.id };
  if (!paths["index.html"]) {
    throw new Error("deploy-arweave: dist/ is missing index.html");
  }
  const manifest = {
    manifest: "arweave/paths",
    version: ARWEAVE_MANIFEST_VERSION,
    index: { path: "index.html" },
    paths,
  };
  return {
    json: new TextEncoder().encode(JSON.stringify(manifest)),
    preview: paths,
  };
}

async function main(): Promise<void> {
  const privateKey = process.env.ARWEAVE_DEPLOY_PRIVATE_KEY;
  if (!privateKey || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error(
      "deploy-arweave: ARWEAVE_DEPLOY_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string"
    );
  }
  const chainId = Number(process.env.ARWEAVE_DEPLOY_CHAIN_ID ?? "11155111");
  const paymentBase = PAYMENT_BASE_BY_CHAIN[chainId];
  if (!paymentBase) {
    throw new Error(
      `deploy-arweave: chainId ${chainId} has no Turbo Payment Service URL configured`
    );
  }
  const distDir = process.env.ARWEAVE_DEPLOY_DIST ?? "./dist";
  const gateway = process.env.ARWEAVE_GATEWAY ?? "https://arweave.net";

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
  });

  console.log(`Scanning ${distDir} …`);
  const assets = await walk(distDir);
  if (assets.length === 0) {
    throw new Error(`deploy-arweave: ${distDir} is empty`);
  }
  console.log(`Found ${assets.length} files. Signing …`);

  const signed: SignedAsset[] = [];
  for (const a of assets) signed.push(await signAsset(a, signer));

  let uploadedCount = 0;
  let cachedCount = 0;
  let totalWinc = 0n;
  for (const a of signed) {
    const result = await uploadIfMissing(a, turbo, gateway);
    if (result.uploaded) {
      uploadedCount++;
      totalWinc += BigInt(result.winc);
      console.log(`  + ${a.relPath}  (${a.signedBytes.length} bytes)  → ${a.id}`);
    } else {
      cachedCount++;
      console.log(`  · ${a.relPath}  cached  → ${a.id}`);
    }
  }

  console.log("Building app manifest …");
  const { json: manifestBytes } = buildAppManifest(signed);
  const manifestAsset: DeployAsset = {
    relPath: "__app_manifest__",
    bytes: manifestBytes,
    contentType: ARWEAVE_MANIFEST_CONTENT_TYPE,
  };
  const signedManifest = await signAsset(manifestAsset, signer);
  const manifestResult = await uploadIfMissing(signedManifest, turbo, gateway);
  if (manifestResult.uploaded) {
    totalWinc += BigInt(manifestResult.winc);
  }

  console.log("");
  console.log("=== Deploy summary ===");
  console.log(`  uploaded:  ${uploadedCount} asset${uploadedCount === 1 ? "" : "s"}`);
  console.log(`  cached:    ${cachedCount}`);
  console.log(`  winc:      ${totalWinc.toString()}`);
  console.log(`  appManifestId:  ${signedManifest.id}`);
  console.log(`  url:            ${gateway}/${signedManifest.id}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
