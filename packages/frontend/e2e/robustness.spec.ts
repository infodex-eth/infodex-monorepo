// M16.3 — Negative / robustness line.
//
// The deterministic parts (form validation, free-tier no-funding path) run
// live with just the publisher key. The mock-outage parts (FHE relayer down,
// Turbo failure mid-batch) need request interception the harness doesn't yet
// provide, so they're marked `fixme` with the intended assertion documented —
// the Turbo-failure one is also the seam that produces a bricked listing for
// publish.spec case 4 (cross-device recovery).

import { Buffer } from "node:buffer";
import { test, expect } from "./fixtures";
import { rolesReady, rolesSkipReason } from "./env";
import { publishForm } from "./selectors";
import { ensureBurner } from "./flows";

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

test.describe("M16.3 robustness — mock outages (interception infra pending)", () => {
  test.skip(!rolesReady("publisher"), rolesSkipReason("publisher"));

  // FHE-encryption failure: with the Zama relayer route aborted, pre-flight
  // should surface the StatusPanel error alert (phase "error") rather than hang
  // or commit on-chain. Needs `page.route` against the relayer host.
  test.fixme("FHE relayer outage surfaces a pre-flight error (no on-chain commit)", async () => {});

  // Turbo upload failure mid-batch: abort the upload host AFTER the commit phase
  // → the listing is committed on-chain but the Arweave bundle never completes
  // (a bricked listing). Assert the StatusPanel error + that the listing then
  // shows "upload unfinished" in Account → Published (seeds publish.spec case 4).
  test.fixme("Turbo upload failure mid-batch bricks the listing (feeds case 4)", async () => {});
});
