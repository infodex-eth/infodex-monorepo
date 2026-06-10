// UI-driving flows shared by the M16.3 case suites.
//
// These reuse the REAL publish form / buy panel (no shortcuts) so the specs
// exercise shipped behavior end-to-end. The injected wallet auto-approves the
// single pay-from-wallet tx, so a publish runs without manual prompts but still
// goes through FHE encrypt + Turbo upload on the live stack — hence the long
// completion timeout.

import { Buffer } from "node:buffer";
import type { Page } from "@playwright/test";
import type { PublicClient } from "viem";
import { expect, type RoleSession } from "./fixtures";
import {
  burnerReadyStrip,
  buyPanel,
  deriveBurnerButton,
  ownedRow,
  publishDone,
  publishForm,
  routes,
} from "./selectors";
import {
  LISTING_STATUS,
  SENTINEL_UNSOLD,
  getListing,
  idxsForPublisher,
  type Listing,
} from "./onchain";

/** Navigate to /#/publish and ensure a burner is derived (one EIP-712 sig).
 *  The burner lives in memory only, so a fresh navigation re-derives it. */
export async function ensureBurner(page: Page): Promise<void> {
  await page.goto(routes.publish);
  // Several DeriveBurnerButton instances can coexist (publish gate + pending-
  // uploads banner's "Derive burner to resume") — `.first()` keeps the locator
  // strict-mode-safe; a bare isVisible() would throw on the 2-element match and
  // the catch would silently skip the click (live-run-discovered). Wait for
  // either surface (button or already-derived strip) instead of polling once.
  const derive = deriveBurnerButton(page).first();
  const strip = burnerReadyStrip(page);
  await expect(derive.or(strip).first()).toBeVisible({ timeout: 30_000 });
  if (await derive.isVisible().catch(() => false)) {
    await derive.click();
  }
  await expect(strip).toBeVisible({ timeout: 30_000 });
}

/** Derive a burner on whatever page is loaded (the inline DeriveBurnerButton on
 *  Account → Published / the pending-uploads banner) without navigating away —
 *  navigation reloads the page and drops the in-memory burner. Once cached the
 *  button is replaced by a "Burner: …" label, so we wait for it to disappear. */
export async function deriveBurnerInPlace(page: Page): Promise<void> {
  const derive = deriveBurnerButton(page).first();
  if (await derive.isVisible().catch(() => false)) {
    await derive.click();
    await expect(derive).toBeHidden({ timeout: 30_000 });
  }
}

export interface PublishOptions {
  /** USD price string for the "9.99" field. Default "1.00". */
  priceUsd?: string;
  /** Markdown public description. Default a short stub. */
  description?: string;
  /** Private-file bytes (the encrypted data item's plaintext). */
  privateContent?: string | Uint8Array;
  privateFileName?: string;
  /** Custom stake (ETH). Omit to click "Use suggested" (fully-staked). Set a
   *  tiny value to land in the under-staked sentinel. */
  stakeEth?: string;
  /** >1 selects "Limited run" and fills the copies count. */
  copies?: number;
  /** 0 Soft (default) / 1 Safe / 2 Hard finality. */
  releaseStrategy?: 0 | 1 | 2;
  titleSuffix?: string;
  /** Sentinel feed the new listing should land in (default unsold main feed;
   *  pass SENTINEL_UNDERSTAKED for an under-staked publish). */
  expectSentinel?: bigint;
  /** Publish-completion wait. Default 180s (Turbo credit can take 60–90s). */
  timeoutMs?: number;
}

export interface PublishResult {
  listingIdx: bigint;
  title: string;
  listing: Listing;
}

/** Drive the publish form to completion ("Listing published.") and resolve the
 *  newly-created listing index by diffing the publisher's feed before/after. */
export async function publishListing(
  sess: RoleSession,
  pc: PublicClient,
  opts: PublishOptions = {},
): Promise<PublishResult> {
  const { page, address } = sess;
  const sentinel = opts.expectSentinel ?? SENTINEL_UNSOLD;

  await ensureBurner(page);

  const title = `e2e-${Date.now()}${opts.titleSuffix ? `-${opts.titleSuffix}` : ""}`.slice(0, 31);
  await publishForm.title(page).fill(title);
  await publishForm.price(page).fill(opts.priceUsd ?? "1.00");

  // The markdown editor defaults to the Edit tab; click it defensively so the
  // textarea is visible before filling.
  await page
    .getByRole("tab", { name: "Edit" })
    .click()
    .catch(() => {});
  await publishForm.description(page).fill(opts.description ?? "# e2e\nAutomated publish.");

  if (opts.copies && opts.copies > 1) {
    await selectWithOption(page, "copy").selectOption("1"); // Limited run
    await page.getByPlaceholder("100").fill(String(opts.copies));
  }
  if (opts.releaseStrategy) {
    // 0 (Soft) is the default; only 1/2 need an explicit selection.
    await selectWithOption(page, "finality").selectOption(String(opts.releaseStrategy));
  }

  const raw = opts.privateContent ?? `private-${title}`;
  const buffer = Buffer.from(raw as string | Uint8Array);
  await publishForm
    .privateFile(page)
    .setInputFiles({ name: opts.privateFileName ?? "secret.txt", mimeType: "text/plain", buffer });

  if (opts.stakeEth) {
    await publishForm.stake(page).fill(opts.stakeEth);
  } else {
    await publishForm.useSuggestedStake(page).click();
  }

  const before = await idxsForPublisher(pc, address, sentinel);
  await publishForm.submit(page).click();
  await expect(publishDone(page)).toBeVisible({ timeout: opts.timeoutMs ?? 180_000 });

  const listingIdx = await waitForNewIdx(pc, address, sentinel, before);
  const listing = await getListing(pc, listingIdx);
  return { listingIdx, title, listing };
}

/** Buy a listing through the UI buy panel (one wallet prompt) and wait until
 *  the panel acknowledges the purchase ("Purchased ✓ …" appears in every
 *  post-buy phase). */
export async function buyViaUi(buyer: RoleSession, listingIdx: bigint): Promise<void> {
  const { page } = buyer;
  await page.goto(routes.listing(Number(listingIdx)));
  const buy = buyPanel.buyButton(page);
  await expect(buy).toBeVisible({ timeout: 20_000 });
  await expect(buy).toBeEnabled();
  await buy.click();
  await expect(page.getByText(/Purchased ✓/)).toBeVisible({ timeout: 60_000 });
}

/** Delist via the Account → Published row (native confirm + burner-proxy tx)
 *  and wait until the chain shows Delisted. On-chain `delistListing` is
 *  proxy-gated — `_resolveWallet` reverts for EOA callers (live-run-
 *  discovered) — so the UI's BurnerProxy path is the only delist vehicle. */
export async function delistViaUi(
  sess: RoleSession,
  pc: PublicClient,
  listingIdx: bigint,
): Promise<void> {
  const { page } = sess;
  await page.goto(routes.accountPublished);
  await deriveBurnerInPlace(page);
  const row = ownedRow(page, listingIdx);
  await expect(row).toBeVisible();
  page.once("dialog", (d) => d.accept()); // native confirm()
  await row.getByRole("button", { name: "Delist" }).click();
  await expect
    .poll(async () => Number((await getListing(pc, listingIdx)).status), { timeout: 60_000 })
    .toBe(LISTING_STATUS.Delisted);
}

/** A `<select>` whose option set contains `optionSubstr` — disambiguates the
 *  publish form's Copies ("…copy…") vs Release-strategy ("…finality…") selects
 *  without relying on DaisyUI label association. */
function selectWithOption(page: Page, optionSubstr: string) {
  return page.locator("select").filter({ hasText: optionSubstr });
}

/** Poll the publisher's sentinel feed until a not-previously-present index
 *  shows up (chain reads can lag the UI's success banner by a block). */
export async function waitForNewIdx(
  pc: PublicClient,
  publisher: `0x${string}`,
  sentinel: bigint,
  before: bigint[],
): Promise<bigint> {
  const known = new Set(before.map((i) => i.toString()));
  for (let attempt = 0; attempt < 20; attempt++) {
    const now = await idxsForPublisher(pc, publisher, sentinel);
    const fresh = now.find((i) => !known.has(i.toString()));
    if (fresh !== undefined) return fresh;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(
    `waitForNewIdx: no new listing for ${publisher} in sentinel ${sentinel} after publish`,
  );
}
