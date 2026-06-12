// M16.4 — scripted court/dispute/appeal cases (10–15, 13a, 18, 19), driven by
// the viem/relayer-side juror automation in `court.ts` (NOT the UI; the two
// UI cases live in `court-ui.spec.ts`).
//
// Every trace runs LIVE on the short-window Sepolia stack: real listings
// (published through the UI form — the only way to mint one), raw buyer
// `buyListing`, encrypted juror ballots through the JuryWiring-onboarded
// proxies, and the permissionless `requestFinalize → publicDecrypt → finalize`
// path. Conservation numbers track game-theory.md §"Appeals" and the
// SR5 traces (`test/JurorCourtSR5.ts`); for a $10 listing on the production
// price default: C = 0.00265 ETH, D = 0.0005 ETH, amount = 0.005 ETH.
//
// Wall-clock: each vote round burns its ~30s window only when fewer than
// three jurors vote (all-voted rounds finalize early); appeal/retrial windows
// always burn ~90s. The multi-round traces override the per-test timeout.

import { sepolia } from "viem/chains";
import { encodeFunctionData, type Address, type PublicClient } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { test, expect, type RoleSession } from "./fixtures";
import { requirePk, rolesReady, rolesSkipReason } from "./env";
import { publishListing } from "./flows";
import { BurnerProxy } from "../src/contracts";
import {
  COURT_TIER,
  ESCROW_STATUS,
  GATE,
  GATE_ABI,
  costWeiFor,
  defaultFinalizedLogs,
  expectRevert,
  fallbackSettledLogs,
  getEscrow,
  getListing,
  getPendingBalance,
  retrialTriggeredLogs,
  type Listing,
} from "./onchain";
import {
  COURT,
  COURT_ABI,
  VOTE,
  appealContribution,
  appealViaProxy,
  buyAndRaise,
  castBallots,
  courtExtraData,
  courtVoters,
  drainFeeStore,
  drainPendingWithdrawals,
  finalizeRound,
  fundVotersForRounds,
  getAppealRound,
  preEncryptBallots,
  prefundAppeal,
  proxyActor,
  runVoteRound,
  settleAfterWindow,
  userDecryptHandle,
  type CourtVoters,
  type VoterName,
} from "./court";

const ROLES = ["publisher", "buyer", "admin", "ai1", "ai2"] as const;

/** Per-juror vote plans, named for readability in the cases below. */
const SELLER_2_BUYER_1 = { admin: VOTE.seller, ai1: VOTE.seller, ai2: VOTE.buyer } as const;
const SPLIT_1_1 = { admin: VOTE.seller, ai1: VOTE.buyer } as const;

/** Majority wallets implied by a vote plan + executed ruling. */
function majorityOf(
  voters: CourtVoters,
  votes: Partial<Record<VoterName, bigint>>,
  ruling: number,
): Address[] {
  return (Object.keys(votes) as VoterName[])
    .filter((v) => votes[v] === BigInt(ruling))
    .map((v) => voters[v].wallet);
}

/** Publish a fresh $10 one-copy listing through the UI (the only way to mint
 *  one). The buy is deliberately NOT here: the dispute window (120s) opens at
 *  the buy block, so every case stages its funding/ballots/prefunds first and
 *  then runs the window-critical `buyAndRaise` pair back-to-back. */
async function publishFor(
  seller: RoleSession,
  pc: PublicClient,
  suffix: string,
): Promise<{ listingIdx: bigint; listing: Listing }> {
  return publishListing(seller, pc, { titleSuffix: suffix, priceUsd: "10.00" });
}

/** The staged buy → immediate raise (see `court.ts#buyAndRaise`). */
function buyAndRaiseStaged(
  pc: PublicClient,
  buyer: RoleSession,
  listingIdx: bigint,
  listing: Listing,
): Promise<{ escrowId: bigint; disputeId: bigint }> {
  return buyAndRaise(pc, buyer.walletClient, listingIdx, listing, costWeiFor(listing.priceCentsUSD));
}

/** Wallet hygiene at trace start: park refunds from prior traces back into the
 *  role wallets so float stays usable across the suite. */
async function drainRoles(pc: PublicClient, ...sessions: RoleSession[]): Promise<void> {
  for (const s of sessions) await drainPendingWithdrawals(pc, s.walletClient);
}

test.describe("M16.4 court A — snapshot stability, tier dispatch, quorum, platform drain (cases 10/11/12/19)", () => {
  test.skip(!rolesReady(...ROLES), rolesSkipReason(...ROLES));

  test("cases 10+11+12+19 — seller-wins trace under a drifted price; juror content access", async ({
    wallets,
    sepoliaPublic: pc,
  }) => {
    test.setTimeout(900_000);
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    const admin = await wallets.session("admin");
    const voters = await courtVoters(pc);
    await drainRoles(pc, seller, buyer, admin);

    const { listingIdx, listing } = await publishFor(seller, pc, "c10");
    const C = listing.snapshotCourtCostWei;
    const D = listing.snapshotDeterrenceWei;

    // Everything that costs a block happens BEFORE the buy opens the dispute
    // window: voter gas + ballot ciphertexts (dispute-independent by
    // construction) + the case-10 price move.
    await fundVotersForRounds(pc, voters, admin.walletClient, 1);
    const ballots = await preEncryptBallots(voters, SELLER_2_BUYER_1);

    // ── case 11 — tier dispatch at the JurorCourt ABI layer (direct viem
    // calls): `arbitrationCost` is pure and `createDispute` has no caller
    // gate — both die at the tier decode. The gate-layer bubble through
    // `raiseDispute` is real but un-simulatable outside the buy→raise gap
    // (EscrowLib's window/status guards run first), so the court layer is
    // where the negative is asserted.
    for (const tier of [COURT_TIER.Medium, COURT_TIER.Large]) {
      await expectRevert(
        pc,
        buyer.address,
        {
          address: COURT,
          abi: COURT_ABI,
          functionName: "arbitrationCost",
          args: [courtExtraData(C, tier)],
        },
        "UnsupportedTierInV1",
      );
      await expectRevert(
        pc,
        buyer.address,
        {
          address: COURT,
          abi: COURT_ABI,
          functionName: "createDispute",
          args: [2n, courtExtraData(C, tier)],
        },
        "UnsupportedTierInV1",
      );
    }

    // ── case 10 — freeze-check setup: move the live ETH price AFTER the
    // listing snapshotted S (and before the buy — the buy itself prices off
    // the live var, with the constant-cost excess refunded; every dispute
    // value below must keep deriving from S).
    const priceBefore = await pc.readContract({
      address: GATE,
      abi: GATE_ABI,
      functionName: "ethPriceUsd8Dec",
    });
    const setPrice = async (p: bigint) => {
      const hash = await admin.walletClient.writeContract({
        address: GATE,
        abi: GATE_ABI,
        functionName: "setEthPriceUsd",
        args: [p],
        account: admin.walletClient.account!,
        chain: sepolia,
      });
      await pc.waitForTransactionReceipt({ hash });
    };
    await setPrice(priceBefore * 2n);

    try {
      // The window-critical pair, staged: buy → immediate raiseDispute(Small)
      // (case 11's positive arm).
      const { escrowId, disputeId } = await buyAndRaiseStaged(pc, buyer, listingIdx, listing);
      expect(Number((await getEscrow(pc, escrowId)).status)).toBe(ESCROW_STATUS.InDispute);

      // ── case 12 (route 1), votes first — 2 same-side + 1 differing. The
      // ballots must land inside the ~30s vote window, so they go out
      // immediately; the all-voted trigger then marks the round and the
      // deadline pressure is over (finalize has no window).
      await castBallots(pc, voters, disputeId, ballots);

      // ── M16.1 juror content access — asserted before trusting the votes
      // (the ACL grant happened at raiseDispute; jurors voted with access in
      // hand). Each juror userDecrypts the SAME key the publisher
      // (create-time ACL) recovers — also the cross-wallet userDecrypt
      // spot-check: three distinct wallets decrypt one handle to one value.
      const keyCt = listing.keyCt;
      const publisherKey = await userDecryptHandle(
        privateKeyToAccount(requirePk("publisher")),
        keyCt,
      );
      const jurorKey = await userDecryptHandle(voters.ai1.account, keyCt);
      const adminKey = await userDecryptHandle(voters.admin.account, keyCt);
      expect(jurorKey).toBe(publisherKey);
      expect(adminKey).toBe(publisherKey);
      // A non-juror, non-party wallet has no ACL — the relayer refuses it.
      const stranger = privateKeyToAccount(generatePrivateKey());
      await expect(userDecryptHandle(stranger, keyCt)).rejects.toThrow();

      // Permissionless decrypt+tally, driven by the BUYER (any wallet).
      const { ruling } = await finalizeRound(pc, buyer.walletClient, disputeId, {
        allVoted: true,
      });
      expect(ruling).toBe(1); // seller majority
      expect(Number((await getEscrow(pc, escrowId)).status)).toBe(
        ESCROW_STATUS.AwaitingFinalization,
      );

      // ── case 10 + 19 — settle under the drifted price and assert every
      // value derives from S. Zero the platform baseline first (the fee store
      // has no getter; ogWithdraw round-trips it).
      await drainFeeStore(pc, admin.walletClient);
      const majority = majorityOf(voters, SELLER_2_BUYER_1, 1);
      const jurorsBefore = await Promise.all(majority.map((w) => getPendingBalance(pc, w)));
      const minorityBefore = await getPendingBalance(pc, voters.ai2.wallet);
      const sellerBefore = await getPendingBalance(pc, seller.address);
      const buyerBefore = await getPendingBalance(pc, buyer.address);
      const stakeAtSettle = (await getListing(pc, listingIdx)).stakedWei;

      await settleAfterWindow(pc, seller.walletClient, escrowId, "finalizeIfAppealWindowClosed");

      const escrow = await getEscrow(pc, escrowId);
      expect(Number(escrow.status)).toBe(ESCROW_STATUS.DisputeEndedPublisherWon);

      // Juror payout: buyer's court stake C (from S) split across the 2-juror
      // majority — would be a different number under the drifted price.
      const perJuror = C / BigInt(majority.length);
      const jurorsAfter = await Promise.all(majority.map((w) => getPendingBalance(pc, w)));
      majority.forEach((_, i) => expect(jurorsAfter[i] - jurorsBefore[i]).toBe(perJuror));
      // Out-of-scope flag (M18 debt), documented: the minority juror is NOT
      // penalised today.
      expect(await getPendingBalance(pc, voters.ai2.wallet)).toBe(minorityBefore);

      // Slash: the buyer (loser) forfeits exactly C + D from S — nothing
      // refunds to them...
      expect(await getPendingBalance(pc, buyer.address)).toBe(buyerBefore);
      // ...the seller recovers price + full stake (1-copy sold-out unlock).
      expect((await getPendingBalance(pc, seller.address)) - sellerBefore).toBe(
        BigInt(escrow.amount) + stakeAtSettle,
      );

      // Deterrence transfer (case 10) + platform drain (case 19): OG drains
      // exactly D (from S), and a second drain hits FeeBalanceIs0.
      expect(await drainFeeStore(pc, admin.walletClient)).toBe(D);
      await expectRevert(
        pc,
        admin.address,
        { functionName: "ogWithdraw", args: [] },
        "FeeBalanceIs0",
      );
    } finally {
      await setPrice(priceBefore);
    }
  });
});

test.describe("M16.4 court B — no-majority chain: quorum route 2, tie appeals, 50/50 fallback (cases 12/14/15 + 18-negative)", () => {
  test.skip(!rolesReady(...ROLES), rolesSkipReason(...ROLES));

  // One it for the whole chain: the tie appeals must land inside the 90s
  // appeal windows, which inter-test overhead would eat. One listing, one
  // dispute,
  // three no-majority rounds bridged by the buyer's two free tie appeals
  // (JuryWiring dispute-7 shape).
  test("cases 12+14+15 — split vote → tie appeal ×2 → 50/50 fallback (+ case 18/15 negatives)", async ({
    wallets,
    sepoliaPublic: pc,
  }) => {
    test.setTimeout(1_200_000);
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    const admin = await wallets.session("admin");
    const voters = await courtVoters(pc);
    await drainRoles(pc, seller, buyer, admin);

    const { listingIdx, listing } = await publishFor(seller, pc, "c12b");
    const C = listing.snapshotCourtCostWei;
    const D = listing.snapshotDeterrenceWei;

    // EVERYTHING that costs a block or a relayer round-trip happens before
    // the buy opens the dispute window: voter gas, the buyer's appeal gas
    // (tie appeals are value-0 but the proxy batch still needs gas), the
    // publisher actor for the negative, and the round-0 ballots.
    await fundVotersForRounds(pc, voters, admin.walletClient, 1);
    const buyerActor = await proxyActor(pc, "buyer");
    const publisherActor = await proxyActor(pc, "publisher");
    await prefundAppeal(pc, buyerActor, 0n);
    const ballots = await preEncryptBallots(voters, SPLIT_1_1);

    const fromBlock = await pc.getBlockNumber();
    const { escrowId, disputeId } = await buyAndRaiseStaged(pc, buyer, listingIdx, listing);
    const publisherTieAppealSim = {
      address: publisherActor.proxyAddr,
      abi: [...BurnerProxy.abi, ...GATE_ABI],
      functionName: "executeBatch",
      args: [
        [
          {
            to: GATE,
            value: 0n,
            data: encodeFunctionData({
              abi: GATE_ABI,
              functionName: "appeal",
              args: [escrowId, COURT_TIER.Small],
            }),
          },
        ],
      ],
    } as const;

    // ── case 12 (route 2): two ballots cast, one abstention → the vote
    // window must close, then any wallet drives requestFinalize →
    // publicDecrypt → finalize → no-majority.
    const r0 = await runVoteRound(pc, voters, disputeId, ballots, buyer.walletClient);
    expect(r0.ruling).toBe(0);
    expect((await retrialTriggeredLogs(pc, escrowId, fromBlock)).length).toBe(1);
    expect(Number((await getEscrow(pc, escrowId)).status)).toBe(ESCROW_STATUS.AwaitingRetrial);

    // ── case 14 — inside the open tie-appeal window: the publisher
    // (non-buyer) attempting the tie appeal dies in OnlyBuyerCanAppealTie —
    // simulated through their proxy, the only path that reaches the guard.
    await expectRevert(
      pc,
      publisherActor.burner.address as Address,
      publisherTieAppealSim,
      "OnlyBuyerCanAppealTie",
    );

    // Buyer files the free tie appeal (onboards the buyer's burner stack on a
    // virgin stack; idempotent afterwards).
    await appealViaProxy(pc, buyerActor, escrowId, 0n);

    // No RoundContribution is written on the tie path (struct stays zero).
    const rc = await appealContribution(pc, disputeId, 1);
    expect(rc.appellant.toLowerCase()).toBe("0x0000000000000000000000000000000000000000");
    expect(rc.ownTopUpWei).toBe(0n);
    expect(rc.contingentToOpponentWei).toBe(0n);
    expect(await getAppealRound(pc, disputeId)).toBe(1);
    expect(Number((await getEscrow(pc, escrowId)).status)).toBe(ESCROW_STATUS.InDispute);

    // ── case 18 negative — with an appeal round open, the round-0-only
    // default terminator refuses.
    await expectRevert(
      pc,
      buyer.address,
      { functionName: "triggerDefaultFinalization", args: [escrowId] },
      "DefaultFinalizationOnlyIfNoDispute",
    );

    // Round 1: full abstention → second consecutive no-majority.
    expect((await runVoteRound(pc, voters, disputeId, [], buyer.walletClient)).ruling).toBe(0);

    // Round < 2 in AwaitingRetrial → fallback trigger refuses (case 15 guard).
    await expectRevert(
      pc,
      buyer.address,
      { functionName: "executeAppealFallback", args: [escrowId] },
      "NotAtFallbackTrigger",
    );

    // Second free tie appeal arms round 2; full abstention again → third
    // no-majority across all rounds.
    await appealViaProxy(pc, buyerActor, escrowId, 0n);
    expect(await getAppealRound(pc, disputeId)).toBe(2);
    expect((await runVoteRound(pc, voters, disputeId, [], buyer.walletClient)).ruling).toBe(0);

    // ── case 15 — window still open → AppealWindowStillOpen.
    await expectRevert(
      pc,
      buyer.address,
      { functionName: "executeAppealFallback", args: [escrowId] },
      "AppealWindowStillOpen",
    );

    // Baselines: the pre-dispute platform balance is the drained-to-zero store.
    await drainFeeStore(pc, admin.walletClient);
    const buyerBefore = await getPendingBalance(pc, buyer.address);
    const sellerBefore = await getPendingBalance(pc, seller.address);
    const stake = (await getListing(pc, listingIdx)).stakedWei;
    const amount = BigInt((await getEscrow(pc, escrowId)).amount);
    const settleFrom = await pc.getBlockNumber();

    await settleAfterWindow(pc, buyer.walletClient, escrowId, "executeAppealFallback");

    expect((await fallbackSettledLogs(pc, escrowId, settleFrom)).length).toBe(1);
    // Buyer: half the price + their court cost + their deterrence — the tie
    // path carries no contingent contributions, so refunds are exactly what
    // each side paid in.
    expect((await getPendingBalance(pc, buyer.address)) - buyerBefore).toBe(
      amount - amount / 2n + C + D,
    );
    // Publisher: half the price + their full listing stake.
    expect((await getPendingBalance(pc, seller.address)) - sellerBefore).toBe(
      amount / 2n + stake,
    );
    // "Nothing goes to the platform": the store is exactly as drained.
    await expectRevert(
      pc,
      admin.address,
      { functionName: "ogWithdraw", args: [] },
      "FeeBalanceIs0",
    );
  });
});

test.describe("M16.4 court C — majority appeal mechanics (case 13)", () => {
  test.skip(!rolesReady(...ROLES), rolesSkipReason(...ROLES));

  test("case 13 — symmetric 2C top-up recorded in the RoundContribution struct; winner cannot appeal", async ({
    wallets,
    sepoliaPublic: pc,
  }) => {
    test.setTimeout(900_000);
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    const admin = await wallets.session("admin");
    const voters = await courtVoters(pc);
    await drainRoles(pc, seller, buyer, admin);

    const { listingIdx, listing } = await publishFor(seller, pc, "c13");
    const C = listing.snapshotCourtCostWei;
    const D = listing.snapshotDeterrenceWei;

    // Both rounds' gas + ballots + the buyer's 2C appeal float are staged
    // BEFORE the buy opens the dispute window — nothing burns a block inside
    // a window.
    await fundVotersForRounds(pc, voters, admin.walletClient, 2);
    const buyerActor = await proxyActor(pc, "buyer");
    const publisherActor = await proxyActor(pc, "publisher");
    await prefundAppeal(pc, buyerActor, 2n * C);
    const round0 = await preEncryptBallots(voters, SELLER_2_BUYER_1);
    const round1 = await preEncryptBallots(voters, {
      admin: VOTE.seller,
      ai1: VOTE.seller,
      ai2: VOTE.seller,
    });

    const { escrowId, disputeId } = await buyAndRaiseStaged(pc, buyer, listingIdx, listing);
    expect((await runVoteRound(pc, voters, disputeId, round0, buyer.walletClient)).ruling).toBe(1);

    // appealCost: 2C for the first majority appeal.
    const appealCost = await pc.readContract({
      address: COURT,
      abi: COURT_ABI,
      functionName: "appealCost",
      args: [disputeId, "0x"],
    });
    expect(appealCost).toBe(2n * C);

    // The WINNING party (publisher) appealing reverts OnlyLosingPartyMayAppeal
    // (simulated through their proxy at the exact appeal value).
    await expectRevert(
      pc,
      publisherActor.burner.address as Address,
      {
        address: publisherActor.proxyAddr,
        abi: [...BurnerProxy.abi, ...GATE_ABI],
        functionName: "executeBatch",
        args: [
          [
            {
              to: GATE,
              value: 2n * C,
              data: encodeFunctionData({
                abi: GATE_ABI,
                functionName: "appeal",
                args: [escrowId, COURT_TIER.Small],
              }),
            },
          ],
        ],
        value: 2n * C,
      },
      "OnlyLosingPartyMayAppeal",
    );

    // Losing buyer appeals at exactly 2C (pre-funded — single tx inside the
    // window).
    await appealViaProxy(pc, buyerActor, escrowId, 2n * C);

    // The symmetric top-up is a STRUCT, not an event — read it back.
    const rc = await appealContribution(pc, disputeId, 1);
    expect(rc.appellant.toLowerCase()).toBe(buyer.address.toLowerCase());
    expect(rc.ownTopUpWei).toBe(C);
    expect(rc.contingentToOpponentWei).toBe(C);

    // Round 1 re-decides for the seller (3–0); settle and check the payouts
    // game-theory.md §Appeals prescribes.
    expect((await runVoteRound(pc, voters, disputeId, round1, buyer.walletClient)).ruling).toBe(1);

    await drainFeeStore(pc, admin.walletClient);
    const majority = [voters.admin.wallet, voters.ai1.wallet, voters.ai2.wallet];
    const jurorsBefore = await Promise.all(majority.map((w) => getPendingBalance(pc, w)));
    const buyerBefore = await getPendingBalance(pc, buyer.address);
    const sellerBefore = await getPendingBalance(pc, seller.address);
    const amount = BigInt((await getEscrow(pc, escrowId)).amount);

    await settleAfterWindow(pc, seller.walletClient, escrowId, "finalizeIfAppealWindowClosed");

    // Jurors split the loser's accumulated court stake (2C after one appeal).
    const perJuror = (2n * C) / 3n;
    const jurorsAfter = await Promise.all(majority.map((w) => getPendingBalance(pc, w)));
    majority.forEach((_, i) => expect(jurorsAfter[i] - jurorsBefore[i]).toBe(perJuror));
    // Platform gets exactly D — never scaled by appeals.
    expect(await drainFeeStore(pc, admin.walletClient)).toBe(D);
    // Buyer (final loser) recovers ONLY their contingent contribution (1C):
    // net −(2C + D) on 3C + D paid in. No party-to-party transfer.
    expect((await getPendingBalance(pc, buyer.address)) - buyerBefore).toBe(C);
    // Publisher (winner) recovers price + full original stake; their side
    // never grew (the buyer's contingent C drains back out of stakedWei).
    expect((await getPendingBalance(pc, seller.address)) - sellerBefore).toBe(
      amount + C + D,
    );
    expect((await getListing(pc, listingIdx)).stakedWei).toBe(0n);
  });
});

test.describe("M16.4 court D — verdict-flip 2-round trace, final = seller (case 13a)", () => {
  test.skip(!rolesReady(...ROLES), rolesSkipReason(...ROLES));

  test("case 13a/1 — buyer then publisher appeal, seller wins final: buyer −(2C+D), publisher −2C, jurors +4C, platform +D", async ({
    wallets,
    sepoliaPublic: pc,
  }) => {
    test.setTimeout(1_200_000);
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    const admin = await wallets.session("admin");
    const voters = await courtVoters(pc);
    await drainRoles(pc, seller, buyer, admin);

    const { listingIdx, listing } = await publishFor(seller, pc, "c13a1");
    const C = listing.snapshotCourtCostWei;
    const D = listing.snapshotDeterrenceWei;

    // Stage all three rounds before the buy opens the dispute window: voter
    // gas, both appellants' floats, and every round's ballots (encryption
    // binds only (court, proxy) — never the round).
    const buyerActor = await proxyActor(pc, "buyer");
    const publisherActor = await proxyActor(pc, "publisher");
    await fundVotersForRounds(pc, voters, admin.walletClient, 3);
    await prefundAppeal(pc, buyerActor, 2n * C);
    await prefundAppeal(pc, publisherActor, 4n * C);
    const r0 = await preEncryptBallots(voters, SELLER_2_BUYER_1);
    const r1 = await preEncryptBallots(voters, {
      admin: VOTE.buyer,
      ai1: VOTE.buyer,
      ai2: VOTE.seller,
    });
    const r2 = await preEncryptBallots(voters, {
      admin: VOTE.seller,
      ai1: VOTE.seller,
      ai2: VOTE.seller,
    });

    // Round 0 — seller wins 2–1.
    const { escrowId, disputeId } = await buyAndRaiseStaged(pc, buyer, listingIdx, listing);
    expect((await runVoteRound(pc, voters, disputeId, r0, buyer.walletClient)).ruling).toBe(1);

    // Round 1 — buyer (loser) appeals at 2C; buyer wins 2–1.
    await appealViaProxy(pc, buyerActor, escrowId, 2n * C);
    expect((await runVoteRound(pc, voters, disputeId, r1, buyer.walletClient)).ruling).toBe(2);

    // Round 2 — publisher (new loser) appeals at 4C; seller wins 3–0 (final).
    await appealViaProxy(pc, publisherActor, escrowId, 4n * C);
    const rc2 = await appealContribution(pc, disputeId, 2);
    expect(rc2.appellant.toLowerCase()).toBe(seller.address.toLowerCase());
    expect(rc2.ownTopUpWei).toBe(2n * C);
    expect(rc2.contingentToOpponentWei).toBe(2n * C);
    expect((await runVoteRound(pc, voters, disputeId, r2, buyer.walletClient)).ruling).toBe(1);

    // Settle and assert the SR5 worked-example net flows.
    await drainFeeStore(pc, admin.walletClient);
    const majority = [voters.admin.wallet, voters.ai1.wallet, voters.ai2.wallet];
    const jurorsBefore = await Promise.all(majority.map((w) => getPendingBalance(pc, w)));
    const buyerBefore = await getPendingBalance(pc, buyer.address);
    const sellerBefore = await getPendingBalance(pc, seller.address);
    const amount = BigInt((await getEscrow(pc, escrowId)).amount);

    await settleAfterWindow(pc, buyer.walletClient, escrowId, "finalizeIfAppealWindowClosed");

    // Jurors split the buyer's forfeited 4C court stake (C raise + 1C own +
    // 2C publisher contingent).
    const perJuror = (4n * C) / 3n;
    const jurorsAfter = await Promise.all(majority.map((w) => getPendingBalance(pc, w)));
    majority.forEach((_, i) => expect(jurorsAfter[i] - jurorsBefore[i]).toBe(perJuror));
    expect(await drainFeeStore(pc, admin.walletClient)).toBe(D);
    // Buyer paid 3C + D, recovers their 1C contingent: net −(2C + D).
    expect((await getPendingBalance(pc, buyer.address)) - buyerBefore).toBe(C);
    // Publisher paid 4C on the appeal, recovers price + original stake + 2C
    // own top-up: net −2C (their 2C contingent forfeited with buyer's stake).
    expect((await getPendingBalance(pc, seller.address)) - sellerBefore).toBe(
      amount + (C + D) + 2n * C,
    );
    expect((await getListing(pc, listingIdx)).stakedWei).toBe(0n);
  });
});

test.describe("M16.4 court E — verdict-flip 2-round trace, final = buyer (case 13a)", () => {
  test.skip(!rolesReady(...ROLES), rolesSkipReason(...ROLES));

  test("case 13a/2 — buyer then publisher appeal, buyer wins final: buyer −1C, publisher −(3C+D)", async ({
    wallets,
    sepoliaPublic: pc,
  }) => {
    test.setTimeout(1_200_000);
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    const admin = await wallets.session("admin");
    const voters = await courtVoters(pc);
    await drainRoles(pc, seller, buyer, admin);

    const { listingIdx, listing } = await publishFor(seller, pc, "c13a2");
    const C = listing.snapshotCourtCostWei;
    const D = listing.snapshotDeterrenceWei;

    const buyerActor = await proxyActor(pc, "buyer");
    const publisherActor = await proxyActor(pc, "publisher");
    await fundVotersForRounds(pc, voters, admin.walletClient, 3);
    await prefundAppeal(pc, buyerActor, 2n * C);
    await prefundAppeal(pc, publisherActor, 4n * C);
    const r0 = await preEncryptBallots(voters, SELLER_2_BUYER_1);
    const r1 = await preEncryptBallots(voters, {
      admin: VOTE.buyer,
      ai1: VOTE.buyer,
      ai2: VOTE.seller,
    });
    const r2 = await preEncryptBallots(voters, {
      admin: VOTE.buyer,
      ai1: VOTE.buyer,
      ai2: VOTE.buyer,
    });

    const { escrowId, disputeId } = await buyAndRaiseStaged(pc, buyer, listingIdx, listing);
    expect((await runVoteRound(pc, voters, disputeId, r0, buyer.walletClient)).ruling).toBe(1);

    await appealViaProxy(pc, buyerActor, escrowId, 2n * C);
    expect((await runVoteRound(pc, voters, disputeId, r1, buyer.walletClient)).ruling).toBe(2);

    await appealViaProxy(pc, publisherActor, escrowId, 4n * C);
    expect((await runVoteRound(pc, voters, disputeId, r2, buyer.walletClient)).ruling).toBe(2);

    await drainFeeStore(pc, admin.walletClient);
    const majority = [voters.admin.wallet, voters.ai1.wallet, voters.ai2.wallet];
    const jurorsBefore = await Promise.all(majority.map((w) => getPendingBalance(pc, w)));
    const buyerBefore = await getPendingBalance(pc, buyer.address);
    const sellerBefore = await getPendingBalance(pc, seller.address);
    const amount = BigInt((await getEscrow(pc, escrowId)).amount);

    await settleAfterWindow(pc, seller.walletClient, escrowId, "finalizeIfAppealWindowClosed");

    expect(Number((await getEscrow(pc, escrowId)).status)).toBe(
      ESCROW_STATUS.DisputeEndedBuyerWon,
    );
    // Jurors split the publisher's forfeited 4C side (C snapshot + 1C buyer
    // contingent + 2C own).
    const perJuror = (4n * C) / 3n;
    const jurorsAfter = await Promise.all(majority.map((w) => getPendingBalance(pc, w)));
    majority.forEach((_, i) => expect(jurorsAfter[i] - jurorsBefore[i]).toBe(perJuror));
    expect(await drainFeeStore(pc, admin.walletClient)).toBe(D);
    // Buyer (winner): price refund + their 2C court side back + D back —
    // their 1C round-1 contingent forfeited with the publisher's stake: net −1C.
    expect((await getPendingBalance(pc, buyer.address)) - buyerBefore).toBe(
      amount + 2n * C + D,
    );
    // Publisher (final loser): recovers ONLY their 2C contingent: net −(3C+D).
    expect((await getPendingBalance(pc, seller.address)) - sellerBefore).toBe(2n * C);
    // The whole at-risk stake was slashed.
    expect((await getListing(pc, listingIdx)).stakedWei).toBe(0n);
  });
});

test.describe("M16.4 court F — buyer-abandons-dispute default (case 18)", () => {
  test.skip(!rolesReady(...ROLES), rolesSkipReason(...ROLES));

  test("case 18 — no votes → no-majority → buyer idle → seller-wins default, entire buyerDisputeFee → platform", async ({
    wallets,
    sepoliaPublic: pc,
  }) => {
    test.setTimeout(900_000);
    const seller = await wallets.session("publisher");
    const buyer = await wallets.session("buyer");
    const admin = await wallets.session("admin");
    const voters = await courtVoters(pc);
    await drainRoles(pc, seller, buyer, admin);

    const { listingIdx, listing } = await publishFor(seller, pc, "c18");
    const C = listing.snapshotCourtCostWei;
    const D = listing.snapshotDeterrenceWei;

    const { escrowId, disputeId } = await buyAndRaiseStaged(pc, buyer, listingIdx, listing);

    // Zero votes cast: the window closes, ANY wallet runs requestFinalize and
    // finalize over the three distinct no-vote placeholders (the M16.0
    // duplicate-handle fix proving itself live) → no-majority.
    const { ruling } = await runVoteRound(pc, voters, disputeId, [], seller.walletClient);
    expect(ruling).toBe(0);
    expect(Number((await getEscrow(pc, escrowId)).status)).toBe(ESCROW_STATUS.AwaitingRetrial);

    // Buyer stays idle through the retrial window → default finalization.
    await drainFeeStore(pc, admin.walletClient);
    const sellerBefore = await getPendingBalance(pc, seller.address);
    const buyerBefore = await getPendingBalance(pc, buyer.address);
    const jurorsBefore = await Promise.all(
      [voters.admin.wallet, voters.ai1.wallet, voters.ai2.wallet].map((w) =>
        getPendingBalance(pc, w),
      ),
    );
    const stake = (await getListing(pc, listingIdx)).stakedWei;
    const amount = BigInt((await getEscrow(pc, escrowId)).amount);
    const fromBlock = await pc.getBlockNumber();

    await settleAfterWindow(pc, admin.walletClient, escrowId, "triggerDefaultFinalization");

    expect((await defaultFinalizedLogs(pc, escrowId, fromBlock)).length).toBe(1);
    expect(Number((await getEscrow(pc, escrowId)).status)).toBe(
      ESCROW_STATUS.DisputeEndedPublisherWon,
    );
    // The ENTIRE buyerDisputeFee (C + D) goes to the platform; jurors get
    // nothing on a default.
    expect(await drainFeeStore(pc, admin.walletClient)).toBe(C + D);
    const jurorsAfter = await Promise.all(
      [voters.admin.wallet, voters.ai1.wallet, voters.ai2.wallet].map((w) =>
        getPendingBalance(pc, w),
      ),
    );
    jurorsAfter.forEach((after, i) => expect(after).toBe(jurorsBefore[i]));
    expect(await getPendingBalance(pc, buyer.address)).toBe(buyerBefore);
    // Seller-wins default: price + sold-out stake unlock.
    expect((await getPendingBalance(pc, seller.address)) - sellerBefore).toBe(amount + stake);
  });
});
