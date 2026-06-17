#!/usr/bin/env node
/*
 * slitherSyncSources.cjs — make on-disk sources byte-identical to the Hardhat
 * build-info before running Slither with `--ignore-compile`.
 *
 * Why this exists: Slither (via crytic-compile, with --ignore-compile) takes each
 * source's line/offset map from the build-info AST but reads the source *text from
 * disk*. Hardhat's npm/FHEVM import resolver normalizes some dependency sources
 * before handing them to solc — e.g. @fhevm/solidity/config/ZamaConfig.sol has its
 * relative `import "../lib/FHE.sol"` rewritten to the bare `@fhevm/solidity/lib/
 * FHE.sol` form — so the file embedded in the build-info is a few bytes longer than
 * the copy on disk in node_modules. That byte-offset drift makes Slither abort with
 * "The source code appears to be out of sync with the build artifacts on disk"
 * while it is still *parsing* the file (so slither.config.json `filter_paths`, which
 * only filters reported findings, cannot suppress it).
 *
 * Fix: write the exact compiled text (build-info `input.sources[*].content`) back
 * over each on-disk file that differs, so disk == build-info for every source.
 * Only rewritten dependency copies under node_modules are ever touched, and only in
 * CI where node_modules is an ephemeral, per-job install. Our own contracts already
 * match the build-info and are left untouched.
 */
"use strict";
const fs = require("fs");
const path = require("path");

const root = process.cwd();
const biDir = path.join(root, "artifacts", "build-info");
if (!fs.existsSync(biDir)) {
  console.error(`[slither-sync] no build-info dir at ${biDir} — compile first`);
  process.exit(1);
}
const buildInfos = fs.readdirSync(biDir).filter((f) => f.endsWith(".json"));
if (buildInfos.length === 0) {
  console.error(`[slither-sync] no build-info JSON in ${biDir} — compile first`);
  process.exit(1);
}

let synced = 0;
for (const file of buildInfos) {
  const bi = JSON.parse(fs.readFileSync(path.join(biDir, file), "utf8"));
  const sources = (bi.input && bi.input.sources) || {};
  for (const [key, info] of Object.entries(sources)) {
    if (typeof info.content !== "string") continue;
    // Only rewrite dependency copies under node_modules (bare package source-unit
    // names like @fhevm/solidity/...). Our own contracts/* sources are the source
    // of truth and are never touched — that also prevents a stale extra build-info
    // from clobbering them.
    const target = path.join(root, "node_modules", key);
    if (!fs.existsSync(target)) continue;
    if (fs.readFileSync(target, "utf8") === info.content) continue;
    fs.writeFileSync(target, info.content);
    synced++;
    console.log(`[slither-sync] synced ${key}`);
  }
}
console.log(`[slither-sync] done: ${synced} file(s) updated`);
