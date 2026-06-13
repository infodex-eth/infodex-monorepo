// M16.4 — court cases driven through the SHIPPED UI (cases 25 + 26, B3).
//
// The buyer drives raise-dispute / evidence / appeal / finalize from the
// Purchased tab (`/#/account/purchased`); the juror voting + permissionless
// decrypt-tally runs through the `court.ts` automation in between, exactly as
// a live keeper would. The e2e stack's windows are asymmetric for exactly
// these cases (120s dispute / 30s vote / 90s appeal — the dispute window
// absorbs the buy→raise click-path, the appeal window the appeal clicks).
// Live-timing accommodation: the buyer's
// burner stack + appeal float are pre-staged by the harness BEFORE each
// verdict lands, so the UI's `ensureBurnerStack` resolves `alreadyReady` and
// the appeal is a single burner tx that fits the window. The UI still drives
// the full flow (derive popup → ensureBurnerStack → proxy `executeBatch`) —
// it is never a plain wallet call.

import { Buffer } from "node:buffer";
import type { Locator, Page } from "@playwright/test";
import type { PublicClient } from "viem";
import { test, expect, type RoleSession } from "./fixtures";
import { rolesReady, rolesSkipReason } from "./env";
import { buyViaUi, publishListing } from "./flows";
import { purchasedRow, purchasedRowBox, routes } from "./selectors";
import {
  ESCROW_STATUS,
  GATE,
  GATE_ABI,
  copyPurchasedLogs,
  costWeiFor,
  evidenceLogs,
  expectRevert,
  getEscrow,
  getListing,
  getPendingBalance,
  waitForChainTimestamp,
  type Listing,
} from "./onchain";
import {
  VOTE,
  appealContribution,
  buyAndRaise,
  castBallots,
  courtVoters,
  drainFeeStore,
  drainPendingWithdrawals,
  finalizeRound,
  fundVotersForRounds,
  getAppealRound,
  preEncryptBallots,
  prefundAppeal,
  proxyActor,
  settleAfterWindow,
} from "./court";

const ROLES = ["publisher", "buyer", "admin", "ai1", "ai2"] as const;

/** Re-query the purchased rows and return the row box for `listingIdx`. */
async function refreshedRow(page: Page, listingIdx: bigint): Promise<Locator> {
  await purchasedRow.refresh(page).click();
  const row = purchasedRowBox(page, listingIdx);
  await expect(row).toBeVisible({ timeout: 30_000 });
  return row;
}

/** Publish a $10 single-copy listing through the UI. Buying is left to each
 *  case: the dispute window (120s) opens at the buy block, so staging (voter
 *  gas, ballots, appeal floats) must precede it. */
async function publishFor(
  seller: RoleSession,
  pc: PublicClient,
  suffix: string,
): Promise<{ listingIdx: bigint; listing: Listing }> {
  return publishListing(seller, pc, { titleSuffix: suffix, priceUsd: "10.00" });
}

test.describe("M16.4 court UI — dispute through the UI (case 25)", () => {
  test.skip(!rolesReady(...ROLES), rolesSkipReason(...ROLES));

  test("case 25 — raise (no tier selector) → evidence → fast-lane vote → finalize via the row CTA; payouts per game-theory", async ({
    wallets,
    sepoliaPublic: pc,
  }) => {
    test.setTimeout(1_500_000);
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    const admin = await wallets.session("admin");
    const voters = await courtVoters(pc);
    await drainPendingWithdrawals(pc, buyer.walletClient);
    await drainPendingWithdrawals(pc, seller.walletClient);

    const { listingIdx, listing } = await publishFor(seller, pc, "c25");
    const C = listing.snapshotCourtCostWei;
    const D = listing.snapshotDeterrenceWei;

    // Stage the round BEFORE the buy opens the dispute window: voter gas +
    // buyer-wins 2–1 ballots.
    await fundVotersForRounds(pc, voters, admin.walletClient, 1);
    const ballots = await preEncryptBallots(voters, {
      admin: VOTE.buyer,
      ai1: VOTE.buyer,
      ai2: VOTE.seller,
    });

    // ── Buy via the UI panel, then raise from the Purchased tab — the whole
    // buyer journey on screen. The dispute window is ticking from the buy
    // block, so the navigation → refresh → modal → confirm sequence runs
    // without detours. v1 hardcodes the Small tier — the modal must offer NO
    // tier selector (the Medium/Large block is the viem layer, case 11).
    const fromBlock = await pc.getBlockNumber();
    await buyViaUi(buyer, listingIdx);
    const buyLogs = await copyPurchasedLogs(pc, { buyer: buyer.address, listingIdx }, fromBlock);
    expect(buyLogs.length).toBe(1);
    const escrowId = buyLogs[0].args.escrowId!;
    await buyer.page.goto(routes.accountPurchased);
    const row = await refreshedRow(buyer.page, listingIdx);
    await row.getByRole("button", { name: "Raise dispute" }).click();
    const modal = buyer.page.locator(".modal.modal-open .modal-box");
    await expect(modal).toBeVisible();
    await expect(modal.getByRole("heading", { name: "Raise a dispute" })).toBeVisible();
    await expect(modal.locator("select")).toHaveCount(0);
    await modal.getByRole("button", { name: "Raise dispute" }).click();
    await expect
      .poll(async () => Number((await getEscrow(pc, escrowId)).status), { timeout: 90_000 })
      .toBe(ESCROW_STATUS.InDispute);

    // Ballots go out IMMEDIATELY (the ~30s vote window is ticking); the
    // dispute id comes from the Dispute event the UI tx emitted.
    const disputeLogs = await pc.getContractEvents({
      address: GATE,
      abi: GATE_ABI,
      eventName: "Dispute",
      fromBlock,
    });
    const disputeId = disputeLogs.find((l) => l.args._evidenceGroupID === escrowId)!.args
      ._disputeID!;
    await castBallots(pc, voters, disputeId, ballots);
    await expect(modal).toBeHidden({ timeout: 30_000 }); // raise modal self-closes on receipt

    // ── Evidence (deadline-free: status-gated, not window-gated). First-time
    // uploader path: the flow derives the buyer's burner for the Turbo
    // artifact (one auto-approved EIP-712 popup), uploads under the free
    // tier, then submitEvidence is a wallet popup.
    await row.getByRole("button", { name: "Submit evidence" }).click();
    const evModal = buyer.page.locator(".modal.modal-open .modal-box");
    await expect(evModal.getByRole("heading", { name: "Submit evidence" })).toBeVisible();
    await evModal
      .getByPlaceholder("What does this evidence show?")
      .fill("e2e: the delivered file did not match the listing description.");
    await evModal.locator('input[type="file"]').setInputFiles({
      name: "evidence.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("e2e evidence artifact"),
    });
    await evModal.getByRole("button", { name: "Submit evidence" }).click();
    await expect(evModal).toBeHidden({ timeout: 300_000 });
    const evidence = await evidenceLogs(pc, escrowId, fromBlock);
    expect(evidence.length).toBe(1);
    expect(evidence[0].args._party!.toLowerCase()).toBe(buyer.address.toLowerCase());

    // ── Permissionless decrypt + tally (all three voted → no window wait),
    // then the UI reflects the verdict.
    const { ruling } = await finalizeRound(pc, seller.walletClient, disputeId, {
      allVoted: true,
    });
    expect(ruling).toBe(2);
    // Assert the UI via the row's escrow-status BADGE (scoped to this listing —
    // the buyer's Purchased tab accumulates prior-run rows). The badge loads in
    // bulk with the purchase list (reliable); the per-row ruling-history detail
    // loads async and races under many rows (live-discovered), so the UI check
    // anchors on the always-present badge while the verdict is verified on-chain.
    const verdictRow = await refreshedRow(buyer.page, listingIdx);
    await expect(verdictRow.getByText("Awaiting finalization")).toBeVisible({ timeout: 30_000 });

    // ── Negatives while the dispute is live-settled: a third party (juror
    // wallet — neither buyer nor seller) submitting evidence reverts
    // NotAParty; the seller is never offered dispute actions (the Purchased
    // tab is buyer-scoped — the escrow simply isn't theirs).
    await expectRevert(
      pc,
      admin.address,
      { functionName: "submitEvidence", args: [escrowId, "ar://e2e-third-party"] },
      "NotAParty",
    );
    await seller.page.goto(routes.accountPurchased);
    await expect(seller.page.getByText(/Purchased/).first()).toBeVisible({ timeout: 30_000 });
    await expect(purchasedRowBox(seller.page, listingIdx)).toHaveCount(0);

    // ── Settle through the row's "Finalize" CTA once the appeal window
    // closes; payouts must match game-theory.md (buyer-wins, round 0):
    // jurors split C, platform takes D, buyer recovers price + C + D, the
    // publisher's at-risk stake is slashed in full.
    await drainFeeStore(pc, admin.walletClient);
    const majority = [voters.admin.wallet, voters.ai1.wallet];
    const jurorsBefore = await Promise.all(majority.map((w) => getPendingBalance(pc, w)));
    const buyerBefore = await getPendingBalance(pc, buyer.address);
    const sellerBefore = await getPendingBalance(pc, seller.address);
    const amount = BigInt((await getEscrow(pc, escrowId)).amount);
    const retrialDeadline = BigInt((await getEscrow(pc, escrowId)).retrialDeadline);
    await waitForChainTimestamp(pc, retrialDeadline, { timeoutMs: 180_000 });

    const rowAfter = await refreshedRow(buyer.page, listingIdx);
    await rowAfter.getByRole("button", { name: "Finalize", exact: true }).click();
    await expect
      .poll(async () => Number((await getEscrow(pc, escrowId)).status), { timeout: 120_000 })
      .toBe(ESCROW_STATUS.DisputeEndedBuyerWon);
    const settledRow = await refreshedRow(buyer.page, listingIdx);
    await expect(settledRow.getByText("Dispute ended — buyer won")).toBeVisible({ timeout: 30_000 });

    const perJuror = C / 2n;
    const jurorsAfter = await Promise.all(majority.map((w) => getPendingBalance(pc, w)));
    majority.forEach((_, i) => expect(jurorsAfter[i] - jurorsBefore[i]).toBe(perJuror));
    expect(await drainFeeStore(pc, admin.walletClient)).toBe(D);
    expect((await getPendingBalance(pc, buyer.address)) - buyerBefore).toBe(amount + C + D);
    expect(await getPendingBalance(pc, seller.address)).toBe(sellerBefore);
    expect((await getListing(pc, listingIdx)).stakedWei).toBe(0n);
  });
});

test.describe("M16.4 court UI — appeal through the UI (case 26)", () => {
  test.skip(!rolesReady(...ROLES), rolesSkipReason(...ROLES));

  test("case 26a — losing buyer appeals a majority verdict at 2C via the burner-proxy flow; winner sees no appeal", async ({
    wallets,
    sepoliaPublic: pc,
  }) => {
    test.setTimeout(1_500_000);
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    const admin = await wallets.session("admin");
    const voters = await courtVoters(pc);
    await drainPendingWithdrawals(pc, buyer.walletClient);
    await drainPendingWithdrawals(pc, seller.walletClient);

    const { listingIdx, listing } = await publishFor(seller, pc, "c26a");
    const C = listing.snapshotCourtCostWei;

    // Stage both rounds + the buyer's appeal float BEFORE the buy opens the
    // dispute window. The burner stack is ensured here so the UI's
    // ensureBurnerStack resolves ready and the appeal fits the 90s window
    // as a single proxy tx.
    const buyerActor = await proxyActor(pc, "buyer");
    await fundVotersForRounds(pc, voters, admin.walletClient, 2);
    await prefundAppeal(pc, buyerActor, 2n * C);
    const r0 = await preEncryptBallots(voters, {
      admin: VOTE.seller,
      ai1: VOTE.seller,
      ai2: VOTE.buyer,
    });
    const r1 = await preEncryptBallots(voters, {
      admin: VOTE.buyer,
      ai1: VOTE.buyer,
      ai2: VOTE.buyer,
    });

    // Round 0 — seller wins 2–1 (buy+raise raw, staged; the UI raise path is
    // case 25 — case 26's UI deliverable is the appeal). Ballots go straight
    // out (the vote window opened at the raise); the buyer page is then
    // pre-positioned on the Purchased tab so the post-verdict refresh →
    // appeal click fits the appeal window.
    const { escrowId, disputeId } = await buyAndRaise(
      pc,
      buyer.walletClient,
      listingIdx,
      listing,
      costWeiFor(listing.priceCentsUSD),
    );
    await castBallots(pc, voters, disputeId, r0);
    await buyer.page.goto(routes.accountPurchased);
    await expect(purchasedRowBox(buyer.page, listingIdx)).toBeVisible({ timeout: 60_000 });
    expect(
      (await finalizeRound(pc, seller.walletClient, disputeId, { allVoted: true })).ruling,
    ).toBe(1);

    // ── The losing buyer appeals from the row CTA — straight to the click:
    // every second here is appeal-window budget (90s from the verdict). The
    // flow derives the burner (auto-approved EIP-712 popup), finds the stack
    // ready, and routes appeal through BurnerProxy.executeBatch at exactly 2C.
    // The appeal landing is verified on-chain (getAppealRound → 1); the racy
    // per-row ruling-history detail is not asserted here (it would also burn
    // round-1 window budget).
    const row = await refreshedRow(buyer.page, listingIdx);
    await row.getByRole("button", { name: "Appeal verdict" }).click();
    const modal = buyer.page.locator(".modal.modal-open .modal-box");
    await modal.getByRole("button", { name: "Appeal", exact: true }).click();
    await expect(modal).toBeHidden({ timeout: 180_000 });
    await expect.poll(() => getAppealRound(pc, disputeId), { timeout: 60_000 }).toBe(1);

    // The symmetric top-up landed: own 1C + contingent 1C, appellant = buyer.
    const rc = await appealContribution(pc, disputeId, 1);
    expect(rc.appellant.toLowerCase()).toBe(buyer.address.toLowerCase());
    expect(rc.ownTopUpWei).toBe(C);
    expect(rc.contingentToOpponentWei).toBe(C);

    // Round 1 — buyer wins 3–0. The WINNING buyer must get no appeal CTA
    // while the window is open (and the seller, as a non-buyer, has no
    // dispute surface at all — asserted in case 25).
    await castBallots(pc, voters, disputeId, r1);
    expect(
      (await finalizeRound(pc, seller.walletClient, disputeId, { allVoted: true })).ruling,
    ).toBe(2);

    // Round-1 buyer-win is verified on-chain above; the WINNING buyer must get
    // no appeal CTA on the row.
    const rowAfter = await refreshedRow(buyer.page, listingIdx);
    await expect(rowAfter.getByRole("button", { name: /Appeal/ })).toHaveCount(0);

    // Settle (harness keeper) so the permanent stack carries no open court
    // state; the UI then reflects the final verdict via the reliable badge.
    await settleAfterWindow(pc, admin.walletClient, escrowId, "finalizeIfAppealWindowClosed");
    expect(Number((await getEscrow(pc, escrowId)).status)).toBe(ESCROW_STATUS.DisputeEndedBuyerWon);
    await expect(
      (await refreshedRow(buyer.page, listingIdx)).getByText("Dispute ended — buyer won"),
    ).toBeVisible({ timeout: 30_000 });
  });

  test("case 26b — tie verdict: buyer-only free appeal via the UI at msg.value = 0", async ({
    wallets,
    sepoliaPublic: pc,
  }) => {
    test.setTimeout(1_500_000);
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    const admin = await wallets.session("admin");
    const voters = await courtVoters(pc);

    const { listingIdx, listing } = await publishFor(seller, pc, "c26b");

    // Stage: split round-0 ballots (1–1, one abstention → no majority),
    // seller-wins round-1 ballots to settle the reopened dispute cleanly
    // (a round-1 no-majority with no tie appeal is unsettleable by design),
    // and gas-only float for the free appeal's proxy tx.
    const buyerActor = await proxyActor(pc, "buyer");
    await fundVotersForRounds(pc, voters, admin.walletClient, 2);
    await prefundAppeal(pc, buyerActor, 0n);
    const r0 = await preEncryptBallots(voters, { admin: VOTE.seller, ai1: VOTE.buyer });
    const r1 = await preEncryptBallots(voters, {
      admin: VOTE.seller,
      ai1: VOTE.seller,
      ai2: VOTE.seller,
    });

    const { escrowId, disputeId } = await buyAndRaise(
      pc,
      buyer.walletClient,
      listingIdx,
      listing,
      costWeiFor(listing.priceCentsUSD),
    );
    await castBallots(pc, voters, disputeId, r0);
    await buyer.page.goto(routes.accountPurchased);
    await expect(purchasedRowBox(buyer.page, listingIdx)).toBeVisible({ timeout: 60_000 });
    // Two ballots only → the round needs the window-close requestFinalize.
    expect(
      (await finalizeRound(pc, seller.walletClient, disputeId, { allVoted: false })).ruling,
    ).toBe(0);

    // ── Buyer's free tie appeal from the row CTA — "Appeal (free)", staking
    // nothing. The tie-modal heading confirms the tie path; the appeal landing
    // is verified on-chain (getAppealRound → 1, zero RoundContribution below).
    const row = await refreshedRow(buyer.page, listingIdx);
    await row.getByRole("button", { name: "Appeal (free)" }).click();
    const modal = buyer.page.locator(".modal.modal-open .modal-box");
    await expect(modal.getByRole("heading", { name: "Appeal the tie" })).toBeVisible();
    await modal.getByRole("button", { name: "Appeal (free)" }).click();
    await expect(modal).toBeHidden({ timeout: 180_000 });
    await expect.poll(() => getAppealRound(pc, disputeId), { timeout: 60_000 }).toBe(1);
    // Free appeal: no RoundContribution struct is written.
    const rc = await appealContribution(pc, disputeId, 1);
    expect(rc.ownTopUpWei).toBe(0n);
    expect(rc.contingentToOpponentWei).toBe(0n);

    // Settle the reopened round (seller 3–0) and close out.
    await castBallots(pc, voters, disputeId, r1);
    expect(
      (await finalizeRound(pc, seller.walletClient, disputeId, { allVoted: true })).ruling,
    ).toBe(1);
    await settleAfterWindow(pc, admin.walletClient, escrowId, "finalizeIfAppealWindowClosed");
    expect(Number((await getEscrow(pc, escrowId)).status)).toBe(ESCROW_STATUS.DisputeEndedPublisherWon);
    // UI reflects the final verdict via the reliable escrow-status badge.
    await expect(
      (await refreshedRow(buyer.page, listingIdx)).getByText("Dispute ended — publisher won"),
    ).toBeVisible({ timeout: 30_000 });
  });
});
