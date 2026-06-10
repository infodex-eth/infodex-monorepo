// M16.3 — Stake-redesign cases 6–9 (Account → Published controls + sold-out
// refund). Live against the M16.1 short-window Sepolia stack.

import { Buffer } from "node:buffer";
import { parseEther } from "viem";
import { sepolia } from "viem/chains";
import { test, expect } from "./fixtures";
import { rolesReady, rolesSkipReason } from "./env";
import { buyPanel, ownedRow, routes } from "./selectors";
import {
  buyViaUi,
  deriveBurnerInPlace,
  publishListing,
  waitForNewIdx,
} from "./flows";
import {
  GATE,
  GATE_ABI,
  LISTING_STATUS,
  SENTINEL_UNDERSTAKED,
  SENTINEL_UNSOLD,
  copyPurchasedLogs,
  costWeiFor,
  getListing,
  getPendingBalance,
  idxsForPublisher,
  isInFeed,
  listingDelistedLogs,
  listingSoldLogs,
  stakeRefundedOnDelistLogs,
  stakeRefundedOnSoldOutLogs,
} from "./onchain";

test.describe("M16.3 stake mutation (cases 6–8)", () => {
  test.skip(!rolesReady("publisher"), rolesSkipReason("publisher"));

  test("case 6 — top-up an under-staked listing moves it into the main feed", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const sess = await wallets.session("publisher");

    // Publish under-staked: a tiny stake lands below the snapshot threshold, so
    // SR3 links it under the under-staked sentinel, NOT the unsold feed.
    const { listingIdx } = await publishListing(sess, sepoliaPublic, {
      titleSuffix: "c6",
      priceUsd: "1.00",
      stakeEth: "0.00001",
      expectSentinel: SENTINEL_UNDERSTAKED,
    });
    expect(await isInFeed(sepoliaPublic, SENTINEL_UNSOLD, listingIdx)).toBe(false);
    expect(await isInFeed(sepoliaPublic, SENTINEL_UNDERSTAKED, listingIdx)).toBe(true);

    await sess.page.goto(routes.accountPublished);
    await deriveBurnerInPlace(sess.page);
    const row = ownedRow(sess.page, listingIdx);
    await expect(row).toBeVisible();
    await expect(row.getByText("under-staked")).toBeVisible();

    await row.getByPlaceholder("0.01").fill("0.01"); // > shortfall (~0.0025 ETH)
    await row.getByRole("button", { name: "Top up stake" }).click();

    // moveToFullyStaked relinks it under the unsold sentinel.
    await expect
      .poll(() => isInFeed(sepoliaPublic, SENTINEL_UNSOLD, listingIdx), { timeout: 60_000 })
      .toBe(true);
    expect(await isInFeed(sepoliaPublic, SENTINEL_UNDERSTAKED, listingIdx)).toBe(false);
  });

  test("case 7 — delist refunds the stake and emits the lifecycle events", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const sess = await wallets.session("publisher");
    const { listingIdx } = await publishListing(sess, sepoliaPublic, { titleSuffix: "c7" });
    const fromBlock = await sepoliaPublic.getBlockNumber();

    await sess.page.goto(routes.accountPublished);
    await deriveBurnerInPlace(sess.page);
    const row = ownedRow(sess.page, listingIdx);
    await expect(row).toBeVisible();

    sess.page.once("dialog", (d) => d.accept()); // native confirm()
    await row.getByRole("button", { name: "Delist" }).click();

    await expect
      .poll(async () => Number((await getListing(sepoliaPublic, listingIdx)).status), {
        timeout: 60_000,
      })
      .toBe(LISTING_STATUS.Delisted);
    expect(
      (await listingDelistedLogs(sepoliaPublic, listingIdx, fromBlock)).length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      (
        await stakeRefundedOnDelistLogs(
          sepoliaPublic,
          { listingIdx, publisher: sess.address },
          fromBlock,
        )
      ).length,
    ).toBeGreaterThanOrEqual(1);
  });

  test("case 8 — bundled re-list: old Delisted, new staked at the new amount", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const sess = await wallets.session("publisher");
    const { listingIdx: oldIdx } = await publishListing(sess, sepoliaPublic, {
      titleSuffix: "c8",
      priceUsd: "1.00",
    });

    await sess.page.goto(routes.accountPublished);
    await deriveBurnerInPlace(sess.page);
    const before = await idxsForPublisher(sepoliaPublic, sess.address, SENTINEL_UNSOLD);

    await ownedRow(sess.page, oldIdx)
      .getByRole("button", { name: "Re-list with different stake" })
      .click();
    const modal = sess.page.locator(".modal.modal-open");
    await expect(
      modal.getByRole("heading", { name: "Re-list with different stake" }),
    ).toBeVisible();

    const newStakeEth = "0.02"; // well above threshold → new listing in the main feed
    await modal.locator('input[type="text"]').first().fill(newStakeEth);
    await modal
      .locator('input.file-input[type="file"]')
      .setInputFiles({
        name: "relist.txt",
        mimeType: "text/plain",
        buffer: Buffer.from(`relist-${oldIdx}`),
      });
    await modal.locator("textarea").first().fill("# relisted");
    await modal.getByRole("button", { name: /^Re-list$/ }).click();

    // Old listing becomes Delisted; the new one carries exactly newStake.
    await expect
      .poll(async () => Number((await getListing(sepoliaPublic, oldIdx)).status), {
        timeout: 180_000,
      })
      .toBe(LISTING_STATUS.Delisted);
    const newIdx = await waitForNewIdx(sepoliaPublic, sess.address, SENTINEL_UNSOLD, before);
    const newListing = await getListing(sepoliaPublic, newIdx);
    expect(newListing.stakedWei).toBe(parseEther(newStakeEth));
    expect(Number(newListing.status)).toBe(LISTING_STATUS.Active);
  });
});

test.describe("M16.3 sold-out stake refund (case 9)", () => {
  test.skip(!rolesReady("publisher", "buyer"), rolesSkipReason("publisher", "buyer"));

  test("case 9 — selling the only copy refunds residual stake to the publisher", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");

    // Single-copy SoftFinality listing → buyer access is immediate, and buying
    // the only copy sells it out. (Multi-copy N=2 is case 9b below.)
    const { listingIdx } = await publishListing(seller, sepoliaPublic, {
      titleSuffix: "c9",
      priceUsd: "1.00",
      copies: 1,
      releaseStrategy: 0,
    });
    const fromBlock = await sepoliaPublic.getBlockNumber();
    const beforeBal = await getPendingBalance(sepoliaPublic, seller.address);

    await buyViaUi(buyer, listingIdx);

    // Settle honestly through the buyer UI (B1 receive → rate → approve).
    await buyPanel.receiveButton(buyer.page).click();
    await expect(buyPanel.decryptedBanner(buyer.page)).toBeVisible({ timeout: 60_000 });
    await buyPanel.ratingSelect(buyer.page).selectOption("8");
    await buyPanel.approveButton(buyer.page).click();
    await expect(buyPanel.completedBanner(buyer.page)).toBeVisible({ timeout: 60_000 });

    // ListingSold on the last copy + sold-out stake refund credited to the seller.
    expect(
      (await listingSoldLogs(sepoliaPublic, listingIdx, fromBlock)).length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      (
        await stakeRefundedOnSoldOutLogs(
          sepoliaPublic,
          { listingIdx, publisher: seller.address },
          fromBlock,
        )
      ).length,
    ).toBeGreaterThanOrEqual(1);
    expect(await getPendingBalance(sepoliaPublic, seller.address)).toBeGreaterThan(beforeBal);
  });
});

test.describe("M16.3 multi-copy sold-out stake refund (case 9b, N=2)", () => {
  test.skip(
    !rolesReady("publisher", "buyer", "admin"),
    rolesSkipReason("publisher", "buyer", "admin"),
  );

  test("case 9b — N=2: ListingSold on the last buy, refund only on the LAST settle", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    // Buyer #2 is the admin wallet — no extra role/env var needed; it buys and
    // approves via raw contract writes (the cases-20/21/23 pattern).
    const admin = await wallets.session("admin");

    const { listingIdx, listing } = await publishListing(seller, sepoliaPublic, {
      titleSuffix: "c9b",
      priceUsd: "1.00",
      copies: 2,
      releaseStrategy: 0,
    });
    const fromBlock = await sepoliaPublic.getBlockNumber();
    const beforeBal = await getPendingBalance(sepoliaPublic, seller.address);

    await buyViaUi(buyer, listingIdx);
    const cost = costWeiFor(listing.priceCentsUSD);
    const buyHash = await admin.walletClient.writeContract({
      address: GATE,
      abi: GATE_ABI,
      functionName: "buyListing",
      args: [listingIdx],
      value: cost,
      account: admin.walletClient.account!,
      chain: sepolia,
    });
    await sepoliaPublic.waitForTransactionReceipt({ hash: buyHash });

    // Selling the LAST copy fires ListingSold immediately…
    expect(
      (await listingSoldLogs(sepoliaPublic, listingIdx, fromBlock)).length,
    ).toBeGreaterThanOrEqual(1);
    // …but the residual-stake refund must wait until EVERY escrow settles.
    const refunds = () =>
      stakeRefundedOnSoldOutLogs(sepoliaPublic, { listingIdx, publisher: seller.address }, fromBlock);
    expect((await refunds()).length).toBe(0);

    // Settle #1 — the buyer approves honestly through the UI.
    await buyPanel.receiveButton(buyer.page).click();
    await expect(buyPanel.decryptedBanner(buyer.page)).toBeVisible({ timeout: 60_000 });
    await buyPanel.ratingSelect(buyer.page).selectOption("7");
    await buyPanel.approveButton(buyer.page).click();
    await expect(buyPanel.completedBanner(buyer.page)).toBeVisible({ timeout: 60_000 });
    expect((await refunds()).length).toBe(0); // one of two settled — still held

    // Settle #2 — the admin approves via raw approveDelivery (the LAST settle).
    const adminEscrowId = (
      await copyPurchasedLogs(sepoliaPublic, { buyer: admin.address, listingIdx }, fromBlock)
    )[0].args.escrowId!;
    const approveHash = await admin.walletClient.writeContract({
      address: GATE,
      abi: GATE_ABI,
      functionName: "approveDelivery",
      args: [adminEscrowId, 6],
      account: admin.walletClient.account!,
      chain: sepolia,
    });
    await sepoliaPublic.waitForTransactionReceipt({ hash: approveHash });

    expect((await refunds()).length).toBeGreaterThanOrEqual(1);
    expect(await getPendingBalance(sepoliaPublic, seller.address)).toBeGreaterThan(beforeBal);
  });
});
