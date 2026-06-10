// M16.3 — Buyer happy path + live-runnable buyer cases (16, 17, 24, 20).
// Live against the M16.1 short-window Sepolia stack.
//
// Cases 16/17/24 share ONE SoftFinality listing (serial): buy once, inspect the
// awaiting-decision state from three angles, then approve last. Case 20 (honest
// timeout) needs its own listing (it ends the escrow a different way).

import { sepolia } from "viem/chains";
import { test, expect } from "./fixtures";
import { rolesReady, rolesSkipReason } from "./env";
import { buyPanel, purchasedRow, purchasedRowBox, routes } from "./selectors";
import { buyViaUi, publishListing } from "./flows";
import {
  ESCROW_STATUS,
  GATE,
  GATE_ABI,
  copyPurchasedLogs,
  getEscrow,
  getListing,
  getPendingBalance,
  stakeRefundedOnSoldOutLogs,
  waitForChainTimestamp,
} from "./onchain";

test.describe("M16.3 buyer happy path (cases 16, 17, 24 — shared listing)", () => {
  test.describe.configure({ mode: "serial" });
  test.skip(!rolesReady("publisher", "buyer"), rolesSkipReason("publisher", "buyer"));

  let listingIdx: bigint;
  let escrowId: bigint;
  let sellerAddr: `0x${string}`;

  test("case 16a — buy + receive (B1): CopyPurchased, escrow awaiting, decrypt renders", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    sellerAddr = seller.address;

    const pub = await publishListing(seller, sepoliaPublic, {
      titleSuffix: "buy",
      priceUsd: "1.00",
      releaseStrategy: 0, // Soft → immediate access
    });
    listingIdx = pub.listingIdx;
    const fromBlock = await sepoliaPublic.getBlockNumber();

    await buyViaUi(buyer, listingIdx);

    // CopyPurchased (buyer indexed); escrow created at AwaitingBuyerDecision.
    const logs = await copyPurchasedLogs(
      sepoliaPublic,
      { buyer: buyer.address, listingIdx },
      fromBlock,
    );
    expect(logs.length).toBeGreaterThanOrEqual(1);
    escrowId = logs[0].args.escrowId!;
    const escrow = await getEscrow(sepoliaPublic, escrowId);
    expect(Number(escrow.status)).toBe(ESCROW_STATUS.AwaitingBuyerDecision);
    expect(escrow.buyer.toLowerCase()).toBe(buyer.address.toLowerCase());

    // Receive → userDecrypt + Arweave fetch + AES decrypt → plaintext renders.
    await buyPanel.receiveButton(buyer.page).click();
    await expect(buyPanel.decryptedBanner(buyer.page)).toBeVisible({ timeout: 60_000 });
  });

  test("case 17 — purchases view (B2): status badge, countdown, deep-link", async ({
    wallets,
  }) => {
    test.skip(listingIdx === undefined, "case 16a must run first");
    const buyer = await wallets.session("buyer");
    await buyer.page.goto(routes.accountPurchased);

    // The purchases scan (CopyPurchased getLogs) rides the app's hardcoded
    // public RPC, which can flake under suite load; the view's own remedy is
    // the Refresh button — press it like a user would (bounded retries).
    const row = purchasedRowBox(buyer.page, listingIdx);
    for (let i = 0; i < 4 && !(await row.isVisible().catch(() => false)); i++) {
      const failed = buyer.page.getByText(/Couldn't load your purchases/i);
      if (await failed.isVisible().catch(() => false)) {
        await purchasedRow.refresh(buyer.page).click();
      }
      await buyer.page.waitForTimeout(5_000);
    }
    await expect(row).toBeVisible({ timeout: 20_000 });
    await expect(row.getByText("Awaiting your decision")).toBeVisible();
    // Client-side countdown (useNow) — either ticking or "window closed".
    await expect(row.getByText(/to approve or raise a dispute|window closed/i)).toBeVisible();
    // Re-download deep-links to the listing page (not inline). wouter renders
    // the href without the hash prefix (the hash location hook adds it on
    // navigation) — live-run-discovered.
    await expect(row.getByRole("link", { name: "Receive / Approve" })).toHaveAttribute(
      "href",
      new RegExp(`#?/listings/${listingIdx}$`),
    );
  });

  test("case 24 — cold-reload purchase restore rehydrates the buyer phase", async ({
    wallets,
  }) => {
    test.skip(listingIdx === undefined, "case 16a must run first");
    const buyer = await wallets.session("buyer");
    // Fresh context + fresh page load = cold reload. usePurchaseFlow reads the
    // live escrow (AwaitingBuyerDecision + immediate access) → readyToReceive.
    await buyer.page.goto(routes.listing(Number(listingIdx)));
    await expect(buyPanel.receiveButton(buyer.page)).toBeVisible({ timeout: 30_000 });
    // The idle Buy CTA is gone — the flow knows this wallet already purchased.
    await expect(buyPanel.buyButton(buyer.page)).toHaveCount(0);
  });

  test("case 16b — rate + approve releases payment (escrow Reviewed, seller credited)", async ({
    wallets,
    sepoliaPublic,
  }) => {
    test.skip(listingIdx === undefined || escrowId === undefined, "case 16a must run first");
    const buyer = await wallets.session("buyer");
    const sellerBefore = await getPendingBalance(sepoliaPublic, sellerAddr);

    await buyer.page.goto(routes.listing(Number(listingIdx)));
    await buyPanel.receiveButton(buyer.page).click();
    await expect(buyPanel.decryptedBanner(buyer.page)).toBeVisible({ timeout: 60_000 });

    // "Approve & release" is disabled until a rating 0–10 is chosen.
    await expect(buyPanel.approveButton(buyer.page)).toBeDisabled();
    await buyPanel.ratingSelect(buyer.page).selectOption("9");
    await expect(buyPanel.approveButton(buyer.page)).toBeEnabled();
    await buyPanel.approveButton(buyer.page).click();
    await expect(buyPanel.completedBanner(buyer.page)).toBeVisible({ timeout: 60_000 });

    const escrow = await getEscrow(sepoliaPublic, escrowId);
    expect(Number(escrow.status)).toBe(ESCROW_STATUS.Reviewed);
    // withdrawFromEscrow is seller-only + unwired in the UI — assert the credit.
    expect(await getPendingBalance(sepoliaPublic, sellerAddr)).toBeGreaterThan(sellerBefore);
  });
});

test.describe("M16.3 honest no-dispute timeout (case 20)", () => {
  test.skip(!rolesReady("publisher", "buyer"), rolesSkipReason("publisher", "buyer"));

  test("case 20 — neither approve nor dispute → seller claimPassedDeadline", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");

    const { listingIdx } = await publishListing(seller, sepoliaPublic, {
      titleSuffix: "c20",
      priceUsd: "1.00",
      releaseStrategy: 0,
    });
    const fromBlock = await sepoliaPublic.getBlockNumber();

    await buyViaUi(buyer, listingIdx);
    const logs = await copyPurchasedLogs(
      sepoliaPublic,
      { buyer: buyer.address, listingIdx },
      fromBlock,
    );
    const escrowId = logs[0].args.escrowId!;
    const escrow = await getEscrow(sepoliaPublic, escrowId);
    const sellerBefore = await getPendingBalance(sepoliaPublic, seller.address);

    // Cross the short dispute window, then the seller claims (raw, seller-only —
    // not wired in any UI). The buyer never approves nor disputes.
    await waitForChainTimestamp(sepoliaPublic, escrow.disputeDeadline);
    const hash = await seller.walletClient.writeContract({
      address: GATE,
      abi: GATE_ABI,
      functionName: "claimPassedDeadline",
      args: [escrowId],
      account: seller.walletClient.account!,
      chain: sepolia,
    });
    await sepoliaPublic.waitForTransactionReceipt({ hash });

    const after = await getEscrow(sepoliaPublic, escrowId);
    expect(Number(after.status)).toBe(ESCROW_STATUS.ChallengePeriodEnded);
    expect(await getPendingBalance(sepoliaPublic, seller.address)).toBeGreaterThan(sellerBefore);
    // Single copy → selling out also fires the sold-out stake refund.
    expect(
      (
        await stakeRefundedOnSoldOutLogs(
          sepoliaPublic,
          { listingIdx, publisher: seller.address },
          fromBlock,
        )
      ).length,
    ).toBeGreaterThanOrEqual(1);
  });
});
