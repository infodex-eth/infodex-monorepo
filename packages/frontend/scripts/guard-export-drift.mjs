#!/usr/bin/env node
// M23.5 contracts export-drift guard. Fails when the committed frontend ABIs in
// src/contracts.json are stale vs. the freshly-compiled contracts (the root-docs
// "viem ABIs drift silently" gotcha) — i.e. a contract ABI changed without a
// `pnpm hardhat:export:*` re-run.
//
// Contract-free by design: it diffs the committed contracts.json ABI against each
// contract's freshly-compiled artifacts/**/<Name>.json ABI BY NAME. It never reads
// deployments/ (gitignored) and never re-runs export, so it works in a clean CI
// checkout. Requires `pnpm hardhat:compile` to have populated artifacts/ first.
// Run: `pnpm guard:export-drift`.

import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const FE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACTS_JSON = join(FE_ROOT, "src", "contracts.json");
const ARTIFACTS_DIR = join(FE_ROOT, "..", "contracts", "artifacts", "contracts");

function fail(msg) {
  console.error(`✗ guard:export-drift — ${msg}`);
  process.exit(1);
}

if (!existsSync(CONTRACTS_JSON)) fail(`contracts.json not found at ${CONTRACTS_JSON}`);
if (!existsSync(ARTIFACTS_DIR))
  fail(`artifacts/ not found at ${ARTIFACTS_DIR} — run \`pnpm hardhat:compile\` first.`);

// Stable, key-order- and entry-order-independent ABI fingerprint: pure reordering is
// not drift, but any added/removed/changed fragment is.
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + stable(v[k]))
      .join(",")}}`;
  return JSON.stringify(v);
}
const canonAbi = (abi) => JSON.stringify(abi.map(stable).sort());

// Find artifacts/contracts/**/<Name>.json (skip Hardhat .dbg.json sidecars) whose
// compiled `contractName` matches — robust to a contract living in a differently-named .sol.
function findArtifact(name, dir = ARTIFACTS_DIR) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      const hit = findArtifact(name, p);
      if (hit) return hit;
    } else if (entry === `${name}.json`) {
      try {
        const art = JSON.parse(readFileSync(p, "utf8"));
        if (art.contractName === name && Array.isArray(art.abi)) return art;
      } catch {
        /* not a hardhat artifact — ignore */
      }
    }
  }
  return null;
}

const committed = JSON.parse(readFileSync(CONTRACTS_JSON, "utf8"));
const names = Object.keys(committed.contracts ?? {});
if (names.length === 0) fail("contracts.json has no `contracts` — malformed export.");

const drifted = [];
const missing = [];
for (const name of names) {
  const art = findArtifact(name);
  if (!art) {
    missing.push(name);
    continue;
  }
  if (canonAbi(committed.contracts[name].abi) !== canonAbi(art.abi)) drifted.push(name);
}

if (missing.length)
  fail(
    `no compiled artifact for: ${missing.join(", ")} — contract renamed/removed, or compile incomplete.`,
  );
if (drifted.length)
  fail(
    `ABI drift in: ${drifted.join(", ")} — committed src/contracts.json is stale vs. compiled artifacts. ` +
      `Re-run \`pnpm hardhat:export:sepolia\` (after a deploy) so the frontend ABI matches the contracts.`,
  );

console.log(`✓ guard:export-drift — ${names.length} contract ABIs match compiled artifacts (${names.join(", ")})`);
