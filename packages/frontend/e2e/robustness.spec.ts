// M16.3 — Negative / robustness line.
//
// The deterministic parts (form validation, free-tier no-funding path) run
// live with just the publisher key. The mock-outage parts (FHE relayer down,
// Turbo failure mid-batch) intercept the third-party hosts with `page.route`
// (M16.3-Live) — the Turbo-failure one is also the seam that produces the
// bricked listing publish.spec case 4 (cross-device recovery) picks up.

import { Buffer } from "node:buffer";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { rolesReady, rolesSkipReason } from "./env";
import { ownedRow, publishDone, publishForm, routes } from "./selectors";
import { deriveBurnerInPlace, ensureBurner, waitForNewIdx } from "./flows";
import { SENTINEL_UNSOLD, idxsForPublisher } from "./onchain";

test.describe("M16.3 robustness — form validation gates submit", () => {
  test.skip(!rolesReady("publisher"), rolesSkipReason("publisher"));

  test("malformed inputs disable Publish; a complete form enables it", async ({ wallets }) => {
    const { page } = await wallets.session("publisher");
    await ensureBurner(page); // connected + Sepolia + burner → only field validity remains

    // Complete, valid form → submit enabled.
    await publishForm.title(page).fill("e2e valid title");
    await expect(page.getByText(/\/32 bytes/)).toBeVisible(); // live byte counter
    await publishForm.price(page).fill("1.00");
    await page
      .getByRole("tab", { name: "Edit" })
      .click()
      .catch(() => {});
    await publishForm.description(page).fill("# ok");
    await publishForm
      .privateFile(page)
      .setInputFiles({ name: "ok.txt", mimeType: "text/plain", buffer: Buffer.from("ok") });
    await publishForm.useSuggestedStake(page).click();
    await expect(publishForm.submit(page)).toBeEnabled();

    // Empty required title → disabled.
    await publishForm.title(page).fill("");
    await expect(publishForm.submit(page)).toBeDisabled();

    // Restore title, malformed price → disabled.
    await publishForm.title(page).fill("e2e valid title");
    await publishForm.price(page).fill("abc");
    await expect(publishForm.submit(page)).toBeDisabled();
  });
});

test.describe("M16.3 robustness — Turbo free-tier no-funding path", () => {
  test.skip(!rolesReady("publisher"), rolesSkipReason("publisher"));

  // Covered in publish.spec.ts case 1: a sub-100 KiB private file skips the
  // Turbo funding tx entirely (post-b1 free-tier fix), so the publish completes
  // without a "Turbo top-up" line and without the "X/X+1" hang. Asserted there
  // via `toHaveCount(0)` on the "Turbo top-up" status line after success.
  test.fixme("sub-100 KiB publish skips the funding tx", async () => {
    // Intentionally empty — the assertion lives on the case-1 happy path so the
    // suite doesn't pay for a second full live publish here.
  });
});

test.describe("M16.3 robustness — mock outages (page.route interception)", () => {
  test.skip(!rolesReady("publisher"), rolesSkipReason("publisher"));

  // FHE-encryption failure: with the Zama relayer host (SepoliaConfig bakes in
  // relayer.testnet.zama.org) aborted, pre-flight fails at the input-proof POST
  // → StatusPanel error alert, and the flow never reaches the pay-from-wallet
  // phase — no funding tx, nothing committed on-chain.
  test("FHE relayer outage surfaces a pre-flight error (no on-chain commit)", async ({
    wallets,
  }) => {
    const sess = await wallets.session("publisher");
    const { page, calls } = sess;
    await ensureBurner(page);
    await page.route(/relayer\.testnet\.zama\.org/, (route) => route.abort());

    await fillValidPublishForm(page, "outage-fhe");
    const sendsBefore = calls["eth_sendTransaction"] ?? 0;
    await publishForm.submit(page).click();

    await expect(page.locator(".alert-error")).toBeVisible({ timeout: 120_000 });
    await expect(publishDone(page)).toHaveCount(0);
    // The injected wallet never served a tx → the chain was never touched.
    expect(calls["eth_sendTransaction"] ?? 0).toBe(sendsBefore);
  });

  // Turbo upload failure mid-batch: pre-flight GETs (the upload-service /info
  // free-tier probe) pass, but every data-item POST is aborted — so the commit
  // phase lands on-chain and the Arweave bundle then never completes: a bricked
  // listing. This is the exact seam publish.spec case 4 (cross-device recovery)
  // needs on the stack; the brick persists on-chain after this test.
  test("Turbo upload failure mid-batch bricks the listing (feeds case 4)", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const sess = await wallets.session("publisher");
    const { page, address } = sess;
    await ensureBurner(page);
    await page.route(/upload\.ardrive\.io/, (route) =>
      route.request().method() === "GET" ? route.continue() : route.abort(),
    );

    const before = await idxsForPublisher(sepoliaPublic, address, SENTINEL_UNSOLD);
    await fillValidPublishForm(page, "outage-turbo");
    await publishForm.submit(page).click();

    // Commit landed (the listing exists on-chain)…
    const listingIdx = await waitForNewIdx(sepoliaPublic, address, SENTINEL_UNSOLD, before);
    // …then the upload batch died: error alert, never "Listing published.".
    await expect(page.locator(".alert-error")).toBeVisible({ timeout: 180_000 });
    await expect(publishDone(page)).toHaveCount(0);

    // The brick is visible in Account → Published: warning badge + the M15
    // "Finish upload" recovery CTA (enabled only once a burner is derived).
    await page.goto(routes.accountPublished);
    await deriveBurnerInPlace(page);
    const row = ownedRow(page, listingIdx);
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expect(row.getByText("upload unfinished")).toBeVisible({ timeout: 60_000 });
    await expect(row.getByRole("button", { name: "Finish upload" })).toBeVisible();
  });
});

/** Fill the publish form with a minimal valid payload (suggested stake). */
async function fillValidPublishForm(page: Page, suffix: string): Promise<void> {
  await publishForm.title(page).fill(`e2e-${Date.now()}-${suffix}`.slice(0, 31));
  await publishForm.price(page).fill("1.00");
  await page
    .getByRole("tab", { name: "Edit" })
    .click()
    .catch(() => {});
  await publishForm.description(page).fill(`# ${suffix}`);
  await publishForm
    .privateFile(page)
    .setInputFiles({ name: `${suffix}.txt`, mimeType: "text/plain", buffer: Buffer.from(suffix) });
  await publishForm.useSuggestedStake(page).click();
  await expect(publishForm.submit(page)).toBeEnabled();
}
