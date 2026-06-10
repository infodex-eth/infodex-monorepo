import { defineConfig, devices } from "@playwright/test";
import { BASE_URL, SHOULD_START_SERVER } from "./e2e/env";

// e2e suite (M16.2). Runs against a LIVE short-window Sepolia stack, so it is
// opt-in (E2E_SEPOLIA=1 + role keys) — see e2e/README.md. When not opted in,
// `SHOULD_START_SERVER` is false: no `pnpm dev` boots and the specs skip at the
// describe level, so `pnpm test:e2e` exits 0 fast and without a browser.
//
// Serial single-worker by design: the cases mutate shared on-chain state on one
// Sepolia deployment, so parallelism would race.

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  // Sweeps accumulated burner residue back to the publisher wallet so the
  // funding tx never starves mid-suite — see e2e/global-setup.ts.
  globalSetup: "./e2e/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  // The live suite leans on four third-party services (Sepolia RPC, Zama
  // relayer, Turbo, Arweave gateways); a publish can stall on any of them.
  // One retry re-runs the failed test on a fresh context/listing — the
  // standard posture for live-infra e2e (live-run-discovered stalls).
  retries: 1,
  reporter: [["list"]],
  // Live publishes (FHE encrypt + Turbo upload + commit) vary 30s–3min, and a
  // case can chain publish + buy + approve — 120s killed a healthy case-20
  // publish mid-flight (live-run-discovered). Serial single-worker suite, so a
  // generous cap only costs wall-clock on genuine failures.
  timeout: 360_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: SHOULD_START_SERVER
    ? {
        command: "pnpm dev",
        url: "http://localhost:5173",
        reuseExistingServer: !process.env.CI,
        timeout: 180_000,
        // Hand the app the harness's funded RPC for its OWN reads (purchases
        // getLogs, receipt waits, block watcher) — the hardcoded public
        // defaults rate-limit under suite load (live-run-discovered). The
        // keyed URL flows env→env; nothing is committed.
        env: { VITE_SEPOLIA_RPC_URL: process.env.E2E_SEPOLIA_RPC_URL ?? "" },
      }
    : undefined,
});
