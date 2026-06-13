// M16.3 — Buyer-guard / finality / evidence negatives (cases 21, 22, 23).
//
// Revert assertions use `simulateContract` (eth_call): no gas, no state change,
// and viem decodes the custom error name from the supplied ABI. Only the
// overpay-refund and the dispute setup send real txs.

import { sepolia } from "viem/chains";
import { parseEther, type Address } from "viem";
import { test, expect } from "./fixtures";
import { hasRole, rolesReady, rolesSkipReason } from "./env";
import { buyViaUi, delistViaUi, publishListing } from "./flows";
import {
  COURT_TIER,
  ESCROW_STATUS,
  GATE,
  GATE_ABI,
  copyPurchasedLogs,
  costWeiFor,
  expectRevert,
  getEscrow,
  getListing,
  getPendingBalance,
  metaEvidenceLogs,
  waitForBlockNumber,
} from "./onchain";

test.describe("M16.3 buyer-guard negatives (case 21)", () => {
  test.skip(!rolesReady("publisher", "buyer"), rolesSkipReason("publisher", "buyer"));

  test("case 21 — underpay / overpay-refund / double-buy on a multi-copy listing", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");

    const { listingIdx, listing } = await publishListing(seller, sepoliaPublic, {
      titleSuffix: "c21",
      priceUsd: "1.00",
      copies: 2, // a copy remains after one buy → second buy hits the per-buyer guard
      releaseStrategy: 0,
    });
    const cost = costWeiFor(listing.priceCentsUSD);

    // Underpay → InsufficientFunds (simulate; no slot consumed).
    await expectRevert(
      sepoliaPublic,
      buyer.address,
      { functionName: "buyListing", args: [listingIdx], value: cost - 1n },
      "InsufficientFunds",
    );

    // Overpay → excess refunded. Net spend ≈ cost + gas, NOT cost + overpay.
    const overpay = cost + parseEther("0.001");
    const balBefore = await sepoliaPublic.getBalance({ address: buyer.address });
    const hash = await buyer.walletClient.writeContract({
      address: GATE,
      abi: GATE_ABI,
      functionName: "buyListing",
      args: [listingIdx],
      value: overpay,
      account: buyer.walletClient.account!,
      chain: sepolia,
    });
    const receipt = await sepoliaPublic.waitForTransactionReceipt({ hash });
    const gas = receipt.gasUsed * receipt.effectiveGasPrice;
    const balAfter = await sepoliaPublic.getBalance({ address: buyer.address });
    const spent = balBefore - balAfter;
    expect(spent).toBeLessThan(overpay + gas); // overpay portion came back
    expect(spent).toBeGreaterThanOrEqual(cost); // the price did leave the wallet

    // Double-buy (same buyer, copy still available) → SenderAlreadyBoughtIt.
    await expectRevert(
      sepoliaPublic,
      buyer.address,
      { functionName: "buyListing", args: [listingIdx], value: cost },
      "SenderAlreadyBoughtIt",
    );
  });

  test("case 21 — buying a delisted listing → ListingIsSoldOut", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");

    const { listingIdx, listing } = await publishListing(seller, sepoliaPublic, {
      titleSuffix: "c21d",
      priceUsd: "1.00",
    });

    // Delist through the UI so the listing is no longer buyable. A raw wallet
    // delistListing is impossible by design — the function resolves its caller
    // via the burner registry and reverts for EOAs (live-run-discovered).
    await delistViaUi(seller, sepoliaPublic, listingIdx);

    await expectRevert(
      sepoliaPublic,
      buyer.address,
      { functionName: "buyListing", args: [listingIdx], value: costWeiFor(listing.priceCentsUSD) },
      "ListingIsSoldOut",
    );
  });
});

test.describe("M16.3 finality negatives (case 22)", () => {
  test.skip(!rolesReady("publisher", "buyer"), rolesSkipReason("publisher", "buyer"));

  test("case 22 — early access → FinalityNotSatisfied; double-release → AlreadyReleased", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");

    // Safe finality (4-block delay) so access isn't immediate.
    const { listingIdx } = await publishListing(seller, sepoliaPublic, {
      titleSuffix: "c22",
      priceUsd: "1.00",
      releaseStrategy: 1,
    });
    await buyViaUi(buyer, listingIdx);
    const boughtAt = await sepoliaPublic.getBlockNumber();

    // Before the window: allowBuyerToAccess reverts FinalityNotSatisfied.
    await expectRevert(
      sepoliaPublic,
      buyer.address,
      { functionName: "allowBuyerToAccess", args: [listingIdx] },
      "FinalityNotSatisfied",
    );

    // Cross the window, release once for real, then a second release reverts.
    await waitForBlockNumber(sepoliaPublic, boughtAt + 5n);
    const hash = await buyer.walletClient.writeContract({
      address: GATE,
      abi: GATE_ABI,
      functionName: "allowBuyerToAccess",
      args: [listingIdx],
      account: buyer.walletClient.account!,
      chain: sepolia,
    });
    await sepoliaPublic.waitForTransactionReceipt({ hash });

    await expectRevert(
      sepoliaPublic,
      buyer.address,
      { functionName: "allowBuyerToAccess", args: [listingIdx] },
      "AlreadyReleased",
    );
  });
});

test.describe("M16.3 evidence / withdraw negatives (case 23)", () => {
  test.skip(!rolesReady("publisher", "buyer"), rolesSkipReason("publisher", "buyer"));

  test("case 23 — MetaEvidence at create; third-party evidence → NotAParty; empty withdraw → NoFundsToWithdraw", async ({
    wallets,
    sepoliaPublic,
  }) => {
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");

    const fromBlock = await sepoliaPublic.getBlockNumber();
    const { listingIdx, listing } = await publishListing(seller, sepoliaPublic, {
      titleSuffix: "c23",
      priceUsd: "1.00",
      releaseStrategy: 0,
    });

    // ERC-1497 MetaEvidence is emitted at createListing.
    expect((await metaEvidenceLogs(sepoliaPublic, fromBlock)).length).toBeGreaterThanOrEqual(1);

    await buyViaUi(buyer, listingIdx);
    const escrowId = (
      await copyPurchasedLogs(sepoliaPublic, { buyer: buyer.address, listingIdx }, fromBlock)
    )[0].args.escrowId!;

    // Open a Small dispute (no voting needed) — value = the snapshotted stakes.
    const disputeValue = listing.snapshotCourtCostWei + listing.snapshotDeterrenceWei;
    const hash = await buyer.walletClient.writeContract({
      address: GATE,
      abi: GATE_ABI,
      functionName: "raiseDispute",
      args: [escrowId, COURT_TIER.Small],
      value: disputeValue,
      account: buyer.walletClient.account!,
      chain: sepolia,
    });
    await sepoliaPublic.waitForTransactionReceipt({ hash });
    expect(Number((await getEscrow(sepoliaPublic, escrowId)).status)).toBe(ESCROW_STATUS.InDispute);

    // A third party (a court role wallet — neither buyer nor seller) submitting
    // evidence reverts NotAParty. Needs a non-party key; skip if none provided.
    const thirdParty: Address | null = hasRole("admin")
      ? (await wallets.session("admin")).address
      : hasRole("ai1")
        ? (await wallets.session("ai1")).address
        : null;
    test.skip(thirdParty === null, "No third-party (admin/ai1) key for the NotAParty check");
    await expectRevert(
      sepoliaPublic,
      thirdParty!,
      { functionName: "submitEvidence", args: [escrowId, "ar://e2e-evidence"] },
      "NotAParty",
    );

    // withdrawFromEscrow with a zero pending balance → NoFundsToWithdraw. The
    // buyer accumulates pendingWithdrawals (dispute refunds) across runs, so a
    // single withdraw would SUCCEED — drain first; the empty-withdraw guard only
    // fires once the balance is zero (the double-withdraw case the comment means).
    if ((await getPendingBalance(sepoliaPublic, buyer.address)) > 0n) {
      const drainHash = await buyer.walletClient.writeContract({
        address: GATE,
        abi: GATE_ABI,
        functionName: "withdrawFromEscrow",
        args: [],
        account: buyer.walletClient.account!,
        chain: sepolia,
      });
      await sepoliaPublic.waitForTransactionReceipt({ hash: drainHash });
    }
    await expectRevert(
      sepoliaPublic,
      buyer.address,
      { functionName: "withdrawFromEscrow", args: [] },
      "NoFundsToWithdraw",
    );
  });
});
