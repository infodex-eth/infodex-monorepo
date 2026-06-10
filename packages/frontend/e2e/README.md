# e2e harness (Playwright)

Drives the app against a **live short-window Sepolia stack** (deployed + exported
by M16.1). The suite is **opt-in** and **never runs** during normal `pnpm test`
(that's vitest, `src/**` only) or `pnpm build`.

## Run

```bash
# from packages/frontend
E2E_SEPOLIA=1 \
E2E_PUBLISHER_PK=0x<32-byte-key> \
pnpm test:e2e
```

First run on a fresh machine needs the browser binary once:

```bash
pnpm exec playwright install chromium
```

## Keys via `.env.local` (instead of inline)

Instead of passing vars inline every run, drop them in a **gitignored** `.env.local` — either next to
the harness (`packages/frontend/e2e/.env.local`) or at the package root
(`packages/frontend/.env.local`); `e2e/env.ts` loads whichever exists. Then just run `pnpm test:e2e`:

```
E2E_SEPOLIA=1
E2E_PUBLISHER_PK=0x<32-byte-key>
E2E_SEPOLIA_RPC_URL=https://eth-sepolia.api.onfinality.io/rpc?apikey=<key>
```

`*.local` is gitignored — use `.env.local`, **not** `.env` (which is not ignored in this package).
Inline / shell-exported vars override the file. Redeploy keys (`SEPOLIA_PRIVATE_KEY` etc.) stay in
`packages/contracts/.env`, not here.

## Environment

| var                   | required           | purpose                                                                      |
| --------------------- | ------------------ | ---------------------------------------------------------------------------- |
| `E2E_SEPOLIA`         | yes (`=1`)         | master opt-in; without it every spec skips and no dev server boots           |
| `E2E_PUBLISHER_PK`    | yes (smoke + most) | publisher/seller wallet                                                      |
| `E2E_BUYER_PK`        | M16.3 / M16.4      | buyer wallet                                                                 |
| `E2E_ADMIN_PK`        | M16.4              | court admin voter                                                            |
| `E2E_AI1_PK`          | M16.4              | AI oracle voter #1                                                           |
| `E2E_AI2_PK`          | M16.4              | AI oracle voter #2                                                           |
| `E2E_SEPOLIA_RPC_URL` | no                 | overrides the public Sepolia RPC (use a funded/private one for the tx paths) |
| `E2E_BASE_URL`        | no                 | dev-server URL (default `http://localhost:5173`)                             |

Keys must be 32-byte hex (`0x`-prefixed or bare). A run with `E2E_SEPOLIA=1` but
a missing/invalid key **skips cleanly** — it does not fail.

## How wallet injection works

- **Node side** (`injected-wallet.ts`): a viem local account + `http(RPC)` wallet
  client implements the EIP-1193 method set — `eth_accounts`, `eth_chainId`,
  `personal_sign`, **`eth_signTypedData_v4`** (burner derivation),
  `eth_sendTransaction` (publish funding tx); other methods fall through to the RPC.
- **Page side** (`INJECT_PROVIDER_FN`): an `addInitScript` installs a thin
  `window.ethereum` that forwards every `request()` to a Playwright-exposed Node
  binding, and pre-seeds `localStorage` (`connectedAddress`, `selectedChain`) so
  the app auto-reconnects before first render.

All crypto stays Node-side, so the injected signature is byte-identical to a
direct `account.signTypedData(...)` — the smoke test asserts the rendered burner
address matches an independently computed one.

## Fixtures (`fixtures.ts`)

- `wallets.session(role)` — isolated context + page with that role's injected
  wallet; also exposes a raw `walletClient` for UI-bypassing on-chain writes
  (seller `withdrawFromEscrow`, M16.4 juror automation) and a `calls` tally.
- `sepoliaPublic` — viem public client for on-chain assertions.

## Helper modules

- `onchain.ts` — contract handles, enums (`LISTING_STATUS` / `ESCROW_STATUS` /
  `COURT_TIER`), sentinels (`SENTINEL_UNSOLD` / `SENTINEL_UNDERSTAKED`), the
  `costWeiFor` price helper, typed `getListing`/`getEscrow`/`getPendingBalance`
  reads, indexed event-log readers, and `waitForChainTimestamp` /
  `waitForBlockNumber` for the short windows. Imports only the alias-free
  `../src/contracts` + `../src/lib/publish/stake` (Playwright resolves the
  closest tsconfig, which has no `@/` paths).
- `flows.ts` — `publishListing` (drives the real form to "Listing published."
  and resolves the new index), `buyViaUi`, `ensureBurner` /
  `deriveBurnerInPlace`.

## Status

- **M16.2:** harness + injected wallet + `smoke.spec.ts`.
- **M16.3 (this PR):** no-ruling case suites — `publish` (1–5), `stake` (6–9),
  `buyer` (16/17/20/24), `negatives` (21–23), `robustness`. Added four
  `data-testid`s (`stake-input`, `rating-select`, `listing-row-*`,
  `purchased-row-*`) for the controls/rows that text/role can't target uniquely;
  everything else stays on verbatim text/role anchors (`byTestIdOrText` remains
  for incremental adoption). The live green run is gated on funded role keys +
  the M16.1 short-window stack and was **not** executed here (same posture as the
  M16.2 smoke test).
- **M16.4:** court/dispute/appeal cases + juror automation, on top of these.
