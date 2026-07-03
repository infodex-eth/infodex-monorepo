# Frontend design rules

This codifies the visual conventions already live in the app — it **documents** the
rules baked into [`src/index.css`](../src/index.css) `@layer base` and the DaisyUI
theme config; it invents none. New UI conforms to these rules.

**Living specimen:** the [`/typography`](../src/components/pages/typography.tsx) route
renders every base element with its canonical styling — a **DEV-only** specimen since
M24.1 (gated behind `import.meta.env.DEV` in `app.tsx`, so Vite tree-shakes it out of
production builds; reachable at `/#/typography` under `pnpm dev`). When in doubt, look
there (and at `@layer base`) before reaching for a utility class.

**Enforced subset:** the four bans flagged 🛡 below are grep-checked in CI by
`pnpm guard:design` (see [Enforcement](#enforcement)). The rest are review conventions —
honored, not (yet) machine-checked.

---

## Typography

Semantic HTML elements **carry their own sizes** — they are styled once in `@layer base`.
Use the right element; do not re-create a heading's look with utilities on a `<div>`, and
do not override a heading's size to impersonate another level.

| Element               | Baked-in style (`@layer base`)                     | Use for                                  |
| --------------------- | -------------------------------------------------- | ---------------------------------------- |
| `h1`                  | `text-5xl font-bold tracking-tighter leading-none` | One hero / page title per page           |
| `h2`                  | `text-4xl font-semibold tracking-tight`            | Major sections                           |
| `h3`                  | `text-3xl font-semibold tracking-tight`            | Sub-sections                             |
| `h4`                  | `text-2xl font-semibold`                           | Card titles, sidebar headings            |
| `h5`                  | `text-xl font-medium`                              | Minor headings, widget titles            |
| `h6`                  | `text-lg font-medium`                              | Smallest heading                         |
| `p`                   | `text-base leading-relaxed pb-3 text-base-content` | Body copy                                |
| `small`, `figcaption` | `text-sm text-base-content/75`                     | Captions, fine print, meta               |
| `a`                   | `link underline underline-offset-2`                | Links (header/`.nav-link`: no underline) |
| `code`, `pre`         | `text-sm font-mono bg-base-200`                    | Inline / block code                      |

Rules:

- **🛡 Minimum text size is `text-sm`.** `text-xs` is **banned** — it fails legibility on
  the smallest copy we ship. The smallest base element (`small`/`figcaption`/`code`) is
  already `text-sm`; that is the floor. Badges follow the same floor: use `badge-sm`,
  never `badge-xs`.
- **No size-impersonation in prose flow.** Don't write `<h3 class="text-2xl">` to get an
  h4 — use `<h4>`. Reach for the element whose baked-in size you want.
  - _Sanctioned exception:_ **component-internal titles** (DaisyUI modal-box / `card-title`
    headings) may pin the conventional `font-bold text-lg` (or `text-base` for a compact
    `card-title`). These are component-scoped chrome, not document flow — e.g. the
    raise-dispute / appeal modals and the re-list / finish-upload dialogs.
- **`<p>` owns its rhythm.** Paragraph bottom spacing is the baked-in `pb-3`. The **only**
  sanctioned override is `pb-0` (a trailing paragraph inside an already-padded container).
  Don't add `mb-*`/`mt-*` to paragraphs to re-invent vertical rhythm.

## Spacing & sizing

- **🛡 Stay on the spacing scale.** No arbitrary bracket sizing with a fixed magic number —
  `min-h-[12rem]`, `w-[200px]`, `p-[5]` are **banned**; use the nearest scale token
  (`min-h-48`, `w-52`, `p-1`).
  - _Sanctioned exception:_ **responsive units the scale cannot express** — `vw`, `vh`,
    `vmin`, `vmax`, `em`, `ch`, `%`, and `calc(…)`. The fixed rem-based scale has no
    equivalent for these, so an arbitrary bracket is the correct tool. The three live
    cases are all of this kind and stay: `h-[1.125em]` (icon sized to its text),
    `max-h-[60vh]` (the search dropdown), `max-w-[calc(100vw-2rem)]` (the mobile-safe
    link-preview popover). The guard only flags fixed-length brackets (bare number / `rem`
    / `px`); responsive-unit brackets pass.
- **Pinned radius.** Corner radii come from the theme tokens in `index.css`
  (`--radius-selector 2px`, `--radius-field 3px`, `--radius-box 4px`; `@theme`
  `--radius-sm/md/lg/xl`). Use `rounded-box` / `rounded-field` / `rounded-selector` (and
  the `rounded-sm…xl` scale); never hardcode a `rounded-[…]` px value.

## Buttons

- **🛡 Solid only.** `btn` + a semantic color (`btn-primary`, `btn-neutral`, `btn-error`,
  `btn-warning`, …). **`btn-outline` is banned.** A plain secondary action is
  `btn btn-neutral`; a destructive one is `btn btn-error`; etc. `btn-ghost` is permitted
  for low-emphasis chrome (icon / close-`✕` buttons).
- **Busy state via `<BusyButton>`.** Don't hand-roll a `<button>` + spinner + `disabled`.
  Use [`<BusyButton>`](../src/components/ui/busy-button.tsx) (`@/components/ui`) so the
  loading affordance is consistent everywhere.

## Components over copies

Extract a shared primitive on the **second** occurrence — don't copy-paste a styled block.
The canonical primitives (shipped M23.4) live in [`@/components/ui`](../src/components/ui)
and [`@/lib/fmt`](../src/lib/fmt.ts). Reach for these before re-styling:

| Need                           | Use                                                   | Don't re-inline                                        |
| ------------------------------ | ----------------------------------------------------- | ------------------------------------------------------ |
| Bordered panel shell           | `<Card>` (`@/components/ui`)                          | 🛡 `border border-base-content/25 rounded-box`         |
| Button with a loading state    | `<BusyButton>`                                        | a `<button>` + manual spinner + `disabled`             |
| Empty-list placeholder         | `<EmptyState>`                                        | ad-hoc centered "nothing here" markup                  |
| SR1 over-commit alert          | `<OverCommitWarning>`                                 | a copy of the alert markup                             |
| Upload-phase label             | `uploadPhaseLabel(phase, fallback?)`                  | a local `switch` over `UploadPhase`                    |
| Human error text               | `errMessage(err)` (`@/lib/fmt`)                       | 🛡 inline `shortMessage \|\| message \|\| String(err)` |
| ETH amount / USD price display | `fmtEth` / `trimEth` / `formatPriceUSD` (`@/lib/fmt`) | a local `formatEther` wrapper                          |

The two 🛡 patterns are grep-enforced: the raw `<Card>` shell string must appear **only**
in `src/components/ui/card.tsx`, and the `shortMessage || …` extractor **only** in
`src/lib/fmt.ts`.

## DaisyUI

- **Themes:** `corporate` (light, `--default`) and `business` (dark, `--prefersdark`),
  configured in `index.css` (`@plugin "daisyui"`). The header chain selector does not
  change the theme; OS dark-mode preference does. Design against both.
- **Semantic colors, not raw hex.** Use the DaisyUI semantic tokens — `primary`,
  `neutral`, `base-100/200/300`, `base-content`, `info`, `success`, `warning`, `error`
  (and their `/opacity` modifiers, e.g. `text-base-content/75`). Don't introduce
  `bg-[#…]` literals.
- **Alerts carry meaning.** `alert-info` = neutral notice, `alert-warning` = caution /
  reversible risk, `alert-error` = failure / irreversible risk. Match the severity to the
  variant; don't use `alert-error` for a soft warning.

## Enforcement

- **CI guard — `pnpm guard:design`** (run in
  [`.github/workflows/frontend-ci.yml`](../../../.github/workflows/frontend-ci.yml)).
  Greps `src/**` and exits non-zero on any banned pattern. Two bands:
  - **Style bans:** `text-xs`, `btn-outline`, `btn-xs`, fixed-length arbitrary sizing
    (`-[<number|rem|px>]`).
  - **De-dup bans:** the raw `<Card>` shell outside `card.tsx`; the `errMessage` extractor
    outside `fmt.ts`. (Whitelisted: `publish/private-file-picker.tsx`'s deliberately
    _dashed_ shell; `purchase/log-scan.ts`'s `shortMessage` cause-walk; the
    `instanceof Error ? … : String(err)` idiom in `fhe.worker.ts` /
    `home/turbo-upload-tester.tsx`.)
- **PR checklist:** new UI conforms to `design-rules.md` — semantic elements over styled
  `<div>`s, scale tokens over magic numbers, solid buttons, shared primitives over copies.
