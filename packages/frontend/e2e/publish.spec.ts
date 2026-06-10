// M16.3 — Publish cases 1–5 (UI-driven). Run live against the M16.1
// short-window Sepolia stack; skip cleanly without the publisher key.
//
// These drive the real publish form (FHE encrypt + ANS-104 sign + Turbo
// upload), so each `publishListing` is a full live publish — slow, but it is
// exactly what cases 1–2 assert. Cases 3–5 are lighter (banner / gate UI).

import { test, expect } from "./fixtures";
import { rolesReady, rolesSkipReason } from "./env";
import {
  PUBLISH_STEPS,
  publishDone,
  publishForm,
  publishPrereqDialog,
  resumeUploadsButton,
  routes,
  stakeControls,
} from "./selectors";
import { deriveBurnerInPlace, ensureBurner, publishListing } from "./flows";
import {
  LISTING_STATUS,
  SENTINEL_UNSOLD,
  isInFeed,
  metaEvidenceLogs,
} from "./onchain";

test.describe("M16.3 publish (cases 1–5)", () => {
  test.describe.configure({ mode: "serial" }); // case 2 needs case 1's proxy deployed
  test.skip(!rolesReady("publisher"), rolesSkipReason("publisher"));

  test("case 1 — first-time publish: derive burner → commit → upload all 4 items", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const sess = await wallets.session("publisher");
    const fromBlock = await sepoliaPublic.getBlockNumber();

    const { listingIdx, listing } = await publishListing(sess, sepoliaPublic, {
      titleSuffix: "c1",
      priceUsd: "1.50",
    });

    // StatusPanel phase checklist persists through to the success banner.
    for (const label of [PUBLISH_STEPS.committed, PUBLISH_STEPS.uploading, PUBLISH_STEPS.live]) {
      await expect(sess.page.getByText(label)).toBeVisible();
    }
    await expect(publishDone(sess.page)).toBeVisible();

    // Robustness (sub-100 KiB free-tier path): a tiny private file skips the
    // Turbo funding tx entirely — no "Turbo top-up" line, no "X/X+1" hang.
    await expect(sess.page.getByText("Turbo top-up")).toHaveCount(0);

    // On-chain: Active, wallet-owned, fully staked, manifest set, in main feed.
    expect(listing.exists).toBe(true);
    expect(Number(listing.status)).toBe(LISTING_STATUS.Active);
    expect(listing.publisher.toLowerCase()).toBe(sess.address.toLowerCase());
    expect(listing.stakedWei).toBeGreaterThan(0n);
    expect(listing.manifestId).toMatch(/^0x[0-9a-fA-F]{64}$/);
    expect(await isInFeed(sepoliaPublic, SENTINEL_UNSOLD, listingIdx)).toBe(true);

    // createListing emits ERC-1497 MetaEvidence (case 23 relies on this too).
    const meta = await metaEvidenceLogs(sepoliaPublic, fromBlock);
    expect(meta.length).toBeGreaterThanOrEqual(1);
  });

  test("case 2 — subsequent publish: proxy already deployed (no deploy line)", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const sess = await wallets.session("publisher");

    const { listing } = await publishListing(sess, sepoliaPublic, {
      titleSuffix: "c2",
      priceUsd: "2.00",
    });
    await expect(publishDone(sess.page)).toBeVisible();
    expect(Number(listing.status)).toBe(LISTING_STATUS.Active);

    // The BurnerProxy was deployed by case 1 (or a prior run with this key), so
    // the subsequent path skips deploy → the "Deploy proxy" tx line never shows.
    await expect(sess.page.getByText("Deploy proxy")).toHaveCount(0);
  });

  test("case 3 — resume pending upload after reload (seeded IDB row)", async ({ wallets }) => {
    const sess = await wallets.session("publisher");

    // Seed one committed pending-upload row into infodex-publish/pending-uploads
    // for the connected wallet+chain so the global banner's render gate fires.
    await sess.page.addInitScript(seedPendingUpload, {
      walletAddr: sess.address.toLowerCase(),
      chainId: 11155111,
    });

    // Deriving a burner on the publish page satisfies the banner's
    // `fheWritesEnabled && burner` gate so the Resume button (not the
    // "derive to resume" prompt) renders.
    await ensureBurner(sess.page);
    await expect(sess.page.getByText(/didn't finish/i)).toBeVisible();
    await expect(resumeUploadsButton(sess.page)).toBeVisible();
  });

  test("case 4 — cross-device recovery entry (Account → Published → Finish upload)", async ({
    wallets,
  }) => {
    const sess = await wallets.session("publisher");
    await sess.page.goto(routes.accountPublished);

    // A bricked listing (committed on-chain, manifest never reached Arweave)
    // surfaces an "upload unfinished" badge + "Finish upload" → RecoverUploadModal.
    // The robustness.spec Turbo mid-batch outage test seeds one permanently on
    // the stack; when none is present this case has nothing to recover.
    const finish = stakeControls.finishUploadButton(sess.page);
    const present = await finish
      .first()
      .waitFor({ state: "visible", timeout: 30_000 })
      .then(() => true)
      .catch(() => false);
    test.skip(
      !present,
      "No bricked listing on the stack — run the robustness.spec Turbo-outage test once to seed it",
    );

    // The CTA renders without a burner but is enabled only once one is derived
    // (`writesReady` — the recovery modal needs the burner signature).
    await deriveBurnerInPlace(sess.page);
    await finish.first().click();
    await expect(sess.page.getByRole("heading", { name: "Finish upload" })).toBeVisible();
    await expect(
      sess.page.getByRole("button", { name: /Recover key & pre-fill/ }),
    ).toBeVisible();
  });

  test("case 5a — burner gate disabled on Mainnet (fheWritesEnabled=false)", async ({
    wallets,
  }) => {
    const sess = await wallets.session("publisher");
    await forceSelectedChain(sess.page, "mainnet");
    await sess.page.goto(routes.publish);

    const dialog = publishPrereqDialog(sess.page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(/FHE writes are disabled/i);
    await expect(publishForm.submit(sess.page)).toBeDisabled();
  });

  test("case 5b — burner gate disabled on Hardhat/localhost (read-only)", async ({ wallets }) => {
    // NB: the FE keys localhost to viem's 1337 while the node runs 31337 — this
    // sub-case only exercises the FE gate (no node needed), so it's unaffected.
    const sess = await wallets.session("publisher");
    await forceSelectedChain(sess.page, "localhost");
    await sess.page.goto(routes.publish);

    const dialog = publishPrereqDialog(sess.page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(/FHE writes are disabled/i);
  });
});

/** Page-side init script: write one resumable row into the app's IndexedDB
 *  (idb-keyval store `infodex-publish` / `pending-uploads`, out-of-line keys).
 *  Pure function — serialized into the page, so no outer references. */
function seedPendingUpload(seed: { walletAddr: string; chainId: number }): void {
  const row = {
    id: "e2e-seed",
    walletAddr: seed.walletAddr,
    chainId: seed.chainId,
    burnerAddr: "0x0000000000000000000000000000000000000001",
    proxyAddr: "0x0000000000000000000000000000000000000002",
    manifestId: `0x${"ab".repeat(32)}`,
    ivHex: `0x${"00".repeat(12)}`,
    dataItems: {
      publicMd: new Blob([]),
      privateEnc: new Blob([]),
      metaEvidence: new Blob([]),
      manifest: new Blob([]),
    },
    formArgs: {},
    status: "committed",
    createdAt: 0,
  };
  const open = indexedDB.open("infodex-publish", 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains("pending-uploads")) {
      open.result.createObjectStore("pending-uploads");
    }
  };
  open.onsuccess = () => {
    const db = open.result;
    const tx = db.transaction("pending-uploads", "readwrite");
    tx.objectStore("pending-uploads").put(row, row.manifestId);
  };
}

/** Override the seeded `selectedChain` (the harness sets "sepolia"); runs after
 *  the context init script, so it wins. */
async function forceSelectedChain(
  page: import("@playwright/test").Page,
  value: "mainnet" | "sepolia" | "localhost",
): Promise<void> {
  await page.addInitScript((v) => {
    try {
      window.localStorage.setItem("selectedChain", v);
    } catch {
      /* about:blank — re-runs on the real navigation */
    }
  }, value);
}
