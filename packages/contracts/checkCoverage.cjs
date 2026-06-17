#!/usr/bin/env node
// M22.6 CI coverage gate.
//
// solidity-coverage has no native "fail below threshold" option, so this script
// is the gate the milestone calls for: it reads the istanbul json-summary report
// that `pnpm run coverage` emits (coverage/coverage-summary.json) and exits
// non-zero when any metric drops below the floor declared in `.solcover.js`
// (`coverageThreshold`). The CI workflow runs `coverage` then `coverage:check`.
const fs = require("fs");
const path = require("path");

const summaryPath = path.join(__dirname, "coverage", "coverage-summary.json");
const { coverageThreshold } = require("./.solcover.js");

if (!coverageThreshold || typeof coverageThreshold !== "object") {
  console.error("checkCoverage: no `coverageThreshold` object exported from .solcover.js");
  process.exit(1);
}
if (!fs.existsSync(summaryPath)) {
  console.error(
    `checkCoverage: coverage summary not found at ${summaryPath}.\n` +
      `Run \`pnpm run coverage\` first (it needs the "json-summary" reporter in .solcover.js).`,
  );
  process.exit(1);
}

const { total } = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
let failed = false;
for (const metric of Object.keys(coverageThreshold)) {
  const actual = total[metric] ? total[metric].pct : 0;
  const floor = coverageThreshold[metric];
  const ok = actual >= floor;
  console.log(`${ok ? "OK  " : "FAIL"} ${metric.padEnd(11)} ${actual}% (min ${floor}%)`);
  if (!ok) failed = true;
}

if (failed) {
  console.error("\nCoverage gate FAILED: a metric dropped below its .solcover.js floor.");
  process.exit(1);
}
console.log("\nCoverage gate passed.");
