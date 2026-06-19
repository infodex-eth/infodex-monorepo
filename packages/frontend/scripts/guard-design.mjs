#!/usr/bin/env node
// M23.5 frontend design guard. Whole-tree greps src/** and exits non-zero on any
// banned pattern. Two bands: style bans (design-rules.md §Typography/§Spacing/§Buttons)
// and de-dup bans (the M23.4 shared primitives). See packages/frontend/docs/design-rules.md.
//
// Intentionally dependency-free (Node fs only) so it runs in a clean CI checkout
// before any build step. Run: `pnpm guard:design`.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

// Each rule: a per-line regex, a human message, and the set of files allowed to
// match it (paths relative to src/, posix-style). A match in any non-allowed file fails.
const RULES = [
  // ---- Style bans (design-rules.md 🛡) ----
  {
    id: "text-xs",
    re: /\btext-xs\b/,
    msg: "`text-xs` is banned — minimum text size is `text-sm` (badges: `badge-sm`).",
    allow: [],
  },
  {
    id: "btn-outline",
    re: /\bbtn-outline\b/,
    msg: "`btn-outline` is banned — buttons are solid (`btn` + semantic color; `btn-ghost` for chrome).",
    allow: [],
  },
  {
    id: "btn-xs",
    re: /\bbtn-xs\b/,
    msg: "`btn-xs` is banned — button sizes are default or `btn-sm`.",
    allow: [],
  },
  {
    // Fixed-length arbitrary sizing: a utility `-[…]` whose value is a bare number or
    // a rem/px length (has a scale equivalent). Responsive-unit brackets — vw/vh/em/
    // ch/%/calc(…) — have no scale token and are deliberately NOT matched.
    id: "arbitrary-sizing",
    re: /[a-zA-Z]-\[-?[0-9]*\.?[0-9]+(px|rem)?\]/,
    msg: "arbitrary fixed-length `-[…]` sizing is banned — use a scale token (responsive units vw/vh/em/ch/%/calc are fine).",
    allow: [],
  },
  // ---- De-dup bans (M23.4 shared primitives) ----
  {
    id: "card-shell",
    re: /border border-base-content\/25 rounded-box/,
    msg: "raw Card shell — use `<Card>` from `@/components/ui` (the shell string lives only in card.tsx).",
    // private-file-picker uses a deliberate *dashed* shell (border-dashed), not this one;
    // it won't match the contiguous string, but is whitelisted for robustness.
    allow: ["components/ui/card.tsx", "components/publish/private-file-picker.tsx"],
  },
  {
    re: /\.?shortMessage\s*\|\|/,
    id: "errmessage-extractor",
    msg: "inline `shortMessage || message || String(err)` extractor — use `errMessage` from `@/lib/fmt`.",
    // log-scan.ts uses `if (o.shortMessage)` (cause-walk, no `||`); fhe.worker.ts /
    // turbo-upload-tester.tsx use `instanceof Error ? … : String(err)` (no shortMessage) —
    // none match this pattern, but are whitelisted to document the intent.
    allow: [
      "lib/fmt.ts",
      "lib/purchase/log-scan.ts",
      "lib/publish/fhe.worker.ts",
      "components/home/turbo-upload-tester.tsx",
    ],
  },
];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const violations = [];
for (const file of walk(SRC)) {
  const rel = relative(SRC, file).split("\\").join("/");
  const lines = readFileSync(file, "utf8").split("\n");
  for (const rule of RULES) {
    if (rule.allow.includes(rel)) continue;
    lines.forEach((line, i) => {
      if (rule.re.test(line)) {
        violations.push({ rule, rel, line: i + 1, text: line.trim() });
      }
    });
  }
}

if (violations.length === 0) {
  console.log("✓ guard:design — no banned patterns in src/**");
  process.exit(0);
}

console.error(`✗ guard:design — ${violations.length} banned pattern(s):\n`);
const byRule = new Map();
for (const v of violations) (byRule.get(v.rule.id) ?? byRule.set(v.rule.id, []).get(v.rule.id)).push(v);
for (const [id, vs] of byRule) {
  console.error(`  [${id}] ${vs[0].rule.msg}`);
  for (const v of vs) console.error(`    src/${v.rel}:${v.line}  ${v.text}`);
  console.error("");
}
console.error("See packages/frontend/docs/design-rules.md.");
process.exit(1);
