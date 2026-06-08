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
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [["list"]],
  timeout: 120_000,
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
      }
    : undefined,
});
