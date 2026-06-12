# e2e harness (Playwright)

Drives the app against a **live short-window Sepolia stack** (deployed + exported
by M16.1, stood up by M16.3-Live). The suite is **opt-in** and **never runs**
during normal `pnpm test` (that's vitest, `src/**` only) or `pnpm build`.

## Run (canonical live runbook)

1. **Keys** — drop the role keys in a **gitignored** `.env.local`, either next to the harness
   (`packages/frontend/e2e/.env.local`) or at the package root (`packages/frontend/.env.local`);
   `e2e/env.ts` loads whichever exists (inline / shell-exported vars override it):

   ```
   E2E_SEPOLIA=1
   E2E_SEPOLIA_RPC_URL=https://eth-sepolia.api.onfinality.io/rpc?apikey=<key>
   E2E_PUBLISHER_PK=0x…   # funded: ~0.012 ETH per publish (suite ≈ 13 publishes) — see Funding
   E2E_BUYER_PK=0x…       # funded: buys + case-23 dispute value (~0.03 ETH covers a full run)
   E2E_ADMIN_PK=0x…       # the deployer key; 2nd buyer in case 9b, NotAParty in case 23
   E2E_AI1_PK=0x…         # court voters (M16.4); deploy.ts derives the on-chain ai1/ai2
   E2E_AI2_PK=0x…         #   from the same keys via packages/contracts/.env
   ```

   `*.local` is gitignored — use `.env.local`, **not** `.env` (not ignored here). Redeploy keys
   (`SEPOLIA_PRIVATE_KEY`, `AI_ORACLE_VOTER_*_KEY`, …) stay in `packages/contracts/.env`.

2. **Stack** — the suite expects the **short-window** deployment in `src/contracts.ts`. To (re)stand
   it up, from the repo root (window params inline ONLY — never into `packages/contracts/.env`,
   where `dotenv { override: true }` would silently poison every future deploy):

   ```bash
   VOTE_WINDOW_SECONDS=30 DISPUTE_WINDOW_SECONDS=120 APPEAL_WINDOW_SECONDS=90 \
   SAFE_FINALITY_BLOCKS=2 HARD_FINALITY_BLOCKS=4 \
   pnpm hardhat:deploy:sepolia && pnpm hardhat:export:sepolia
   ```

   Window asymmetry is deliberate (M16.4): only the harness automation votes, so 30s suffices
   there, but the dispute window starts at the **buy** block and must absorb a UI click-path
   (case 25: receipt → navigate → refresh → modal → wallet tx, 35–55s), and the appeal window
   must absorb the UI appeal clicks (case 26, ~15–35s). 120/30/90 keeps every UI-driven court
   case reliably inside its window while the suite still settles each round in seconds.

   `deploy.ts` wires the court AI voters by deriving addresses from
   `AI_ORACLE_VOTER_1_KEY`/`AI_ORACLE_VOTER_2_KEY` in `packages/contracts/.env` (`setAIVoters` is
   one-shot per court deploy). If a wiring tx reverts with a ~27k-gas out-of-gas (RPC lag → gas
   estimated against pre-deploy state), just re-run the deploy command — contracts are reused and
   only the missing wiring txs re-fire.

3. **Browser** (first run on a fresh machine): `pnpm exec playwright install chromium`.

4. **Suite** — from `packages/frontend`:

   ```bash
   pnpm test:e2e                                  # full suite (~13 publishes, ~1h)
   pnpm test:e2e smoke.spec.ts publish.spec.ts    # filtered (any spec-file subset works)
   ```

   On a **freshly redeployed** stack, seed publish-case-4's bricked listing first:
   `pnpm test:e2e robustness.spec.ts` (its Turbo-outage test leaves one permanently); case 4 skips
   with a pointer until then.

## Funding notes

- Each publish drains the publisher wallet by a **gas-price-scaled funding tx** (~0.026 ETH at
  17 gwei, ~0.044 at 25 gwei) that tops up the master-derived **burner** ignoring its balance — the
  residue piles up burner-side. `e2e/global-setup.ts` sweeps it back to the wallet at every
  invocation, so repeated runs are self-sustaining; a **one-shot full suite (~14 publishes) still
  wants ~0.6 ETH wallet float** at spiky gas — with less, run spec-file batches (each invocation
  re-sweeps).
- The buyer needs real headroom too: a buy's upfront cost check is `gasLimit × maxFee` (~0.03 at
  25 gwei), well above the ~0.0005 price — keep ≥0.1 ETH on it for a full run.
- Stake refunds (delist / sold-out) credit `pendingWithdrawals`, not the wallet — drain with a raw
  seller `withdrawFromEscrow` if the wallet runs low.
- `E2E_SEPOLIA_RPC_URL` is also handed to the **app itself** (webServer env →
  `VITE_SEPOLIA_RPC_URL` → prepended to the Sepolia fallback list in `chain-config.ts`): the app's
  own reads (purchases `getLogs`, receipt waits) rate-limit on the public defaults under suite
  load. Without it the suite flakes; with it nothing keyed is committed.
- Playwright traces (`retain-on-failure`) capture the RPC `?apikey=` query param — scrub
  `test-results/` before sharing.

## Environment

| var                   | required           | purpose                                                                      |
| --------------------- | ------------------ | ---------------------------------------------------------------------------- |
| `E2E_SEPOLIA`         | yes (`=1`)         | master opt-in; without it every spec skips and no dev server boots           |
| `E2E_PUBLISHER_PK`    | yes (smoke + most) | publisher/seller wallet                                                      |
| `E2E_BUYER_PK`        | M16.3 / M16.4      | buyer wallet                                                                 |
| `E2E_ADMIN_PK`        | cases 9b, 23; M16.4 | deployer/court-admin wallet; doubles as 2nd buyer (9b) + non-party (23)     |
| `E2E_AI1_PK`          | case 23 alt; M16.4 | AI oracle voter #1                                                           |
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
- **M16.3:** no-ruling case suites — `publish` (1–5), `stake` (6–9), `buyer`
  (16/17/20/24), `negatives` (21–23), `robustness`. Added four `data-testid`s
  (`stake-input`, `rating-select`, `listing-row-*`, `purchased-row-*`) for the
  controls/rows that text/role can't target uniquely; everything else stays on
  verbatim text/role anchors (`byTestIdOrText` remains for incremental adoption).
- **M16.3-Live:** the whole no-ruling suite (25 tests) **runs green live** on the
  short-window Sepolia stack via OnFinality. Added: case 9b (N=2 sold-out, admin
  as 2nd buyer), the two mock-outage tests (`page.route` aborts of
  `relayer.testnet.zama.org` / `upload.ardrive.io` non-GETs), and the permanent
  bricked-listing seam that un-skips publish case 4.
- **M16.4:** court/dispute/appeal cases + juror automation, on top of these.
