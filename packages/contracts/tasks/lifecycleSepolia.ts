import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Wallet } from "ethers";
import { task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { TaskArguments } from "hardhat/types";
import type { BurnerProxyFactory, BurnerRegistry, FHEListingsGate, JurorCourt } from "../types";
import {
  assertBuyerDecryptsListing,
  buyListingAsBuyer,
  fetchPrivateEnc,
  userDecryptAesKey,
  type ExpectedPrivateFile,
} from "./lib/buyerDecryptE2E";
import { ensureBalanceForCall } from "./lib/court";
import {
  buildVoters,
  buyerAppealMajority,
  buyerAppealTie,
  castRoundVotes,
  chainNow,
  computeSnapshots,
  deployerPublisherProxy,
  DISPUTE_WAITING,
  ESCROW_STATUS,
  finalizeRound,
  fundVoterBurners,
  parseEventArg,
  parseEvents,
  preEncryptRound,
  publisherAppealMajority,
  STATUS,
  VOTER_NAMES,
  waitForChainTime,
  type CourtVoters,
  type EncryptedBallot,
  type RoundBallots,
  type VoterName,
} from "./lib/lifecycle";
import { decryptPrivate } from "./lib/publish/aes";
import { stripFileHeader } from "./lib/publish/fileMetadata";
import {
  computeExpected,
  expectedByAddress,
  type AppealAction,
  type ExpectedCredits,
  type Role,
  type Terminal,
} from "./lib/settlementAssert";
import { readSeedOutput } from "./seedDemoListings";

/**
 * The post-deploy listing-lifecycle test harness (Sepolia). Sequentially
 * exercises EVERY settlement code path against the live deployment and
 * asserts exact wei-level credits per party:
 *
 *   - S1/S2      happy paths (approveDelivery / claimPassedDeadline)
 *   - S3–S11     the dispute covering set on throwaway one-copy listings:
 *                every juror vote-count (0 / 1 / 2-same / 2-split / 3-1-2 /
 *                3-0), every terminal (publisher win, buyer win + slash,
 *                round-0 default finalization, 50/50 fallback at round 1 and
 *                at the terminal round), tie appeals (buyer, free), majority
 *                appeals from both sides (buyer wallet-direct, publisher via
 *                proxy), and the 3-round verdict-flip contingent ledger
 *   - S12        two concurrent escrows on the INFINITE demo listing —
 *                sibling coverage-reservation accounting + a publisher-win
 *                dispute (no slash) + the buyer decrypt E2E
 *   - SG / SA    demo spot-checks: gift card (publisher-side decrypt — a
 *                purchase would consume the single copy), artwork (real
 *                ephemeral-buyer purchase + full decrypt E2E + rating)
 *
 * Expected credits come from `tasks/lib/settlementAssert.ts` — a TS mirror
 * of the SettlementLib/EscrowLib bookkeeping — and are cross-checked with
 * event args (`StakeSlashed` / `BuyerFeeSlashed` amounts), terminal escrow
 * status, and `wasFallback`. All payouts are pull-payments, so assertions
 * target `getPendingBalance` deltas (gas never distorts them).
 *
 * Scenarios are isolated: each failure is recorded (best-effort escrow
 * recovery) and the run continues unless `--bail`. Requires
 * `task:court-onboard` and `task:seed-demo-listings` to have run, plus
 * `SEED_BUYER_KEY` / `AI_ORACLE_VOTER_*_KEY` in the env.
 *
 * Usage:
 *   npx hardhat --network sepolia task:lifecycle-sepolia
 *   npx hardhat --network sepolia task:lifecycle-sepolia --list
 *   npx hardhat --network sepolia task:lifecycle-sepolia --only S9
 *   npx hardhat --network sepolia task:lifecycle-sepolia --from S7 --skip SA
 */

const CREATE_GAS_BUDGET = 2_000_000n;
const BUYER_FLOW_GAS_BUDGET = 4_000_000n;

interface RoundPlan {
  votes: RoundBallots;
  expectRuling: 0 | 1 | 2;
  /** Appeal filed AFTER this round's ruling (opens the next round). */
  appeal?: "buyer-tie" | "buyer-majority" | "publisher-majority";
}

interface DisputeSpec {
  id: string;
  desc: string;
  kind: "dispute";
  priceCents: bigint;
  rounds: RoundPlan[];
  terminal: Terminal;
}

interface HappySpec {
  id: string;
  desc: string;
  kind: "happy-approve" | "happy-timeout";
  priceCents: bigint;
  rating?: number;
}

interface SpecialSpec {
  id: string;
  desc: string;
  kind: "s12" | "spot-giftcard" | "spot-artwork";
}

type Spec = DisputeSpec | HappySpec | SpecialSpec;

/// The covering set. Ballots are `admin,ai1,ai2` (1 = seller, 2 = buyer,
/// absent = abstain). Prices vary so scenario listings are distinguishable.
const SCENARIOS: Spec[] = [
  {
    id: "S1",
    kind: "happy-approve",
    desc: "happy path: buyer approves with rating",
    priceCents: 700n,
    rating: 7,
  },
  {
    id: "S2",
    kind: "happy-timeout",
    desc: "happy path: dispute window lapses, claimPassedDeadline",
    priceCents: 800n,
  },
  {
    id: "S3",
    kind: "dispute",
    desc: "R0 unanimous seller-win (3-0), no appeal",
    priceCents: 900n,
    rounds: [{ votes: { admin: 1n, ai1: 1n, ai2: 1n }, expectRuling: 1 }],
    terminal: "finalize-majority",
  },
  {
    id: "S4",
    kind: "dispute",
    desc: "R0 2-1 buyer-win, publisher slashed",
    priceCents: 1000n,
    rounds: [{ votes: { admin: 2n, ai1: 2n, ai2: 1n }, expectRuling: 2 }],
    terminal: "finalize-majority",
  },
  {
    id: "S5",
    kind: "dispute",
    desc: "R0 two same-side votes + abstain, seller-win",
    priceCents: 1100n,
    rounds: [{ votes: { admin: 1n, ai1: 1n }, expectRuling: 1 }],
    terminal: "finalize-majority",
  },
  {
    id: "S6",
    kind: "dispute",
    desc: "R0 single vote → no-majority → abandoned → default finalization",
    priceCents: 1200n,
    rounds: [{ votes: { admin: 1n }, expectRuling: 0 }],
    terminal: "default",
  },
  {
    id: "S7",
    kind: "dispute",
    desc: "R0 zero votes → tie → free buyer tie-appeal → R1 2-1 seller-win",
    priceCents: 1300n,
    rounds: [
      { votes: {}, expectRuling: 0, appeal: "buyer-tie" },
      { votes: { admin: 1n, ai1: 1n, ai2: 2n }, expectRuling: 1 },
    ],
    terminal: "finalize-majority",
  },
  {
    id: "S8",
    kind: "dispute",
    desc: "R0 1-1 split → tie-appeal → R1 zero votes → abandoned → 50/50 fallback",
    priceCents: 1400n,
    rounds: [
      { votes: { admin: 1n, ai1: 2n }, expectRuling: 0, appeal: "buyer-tie" },
      { votes: {}, expectRuling: 0 },
    ],
    terminal: "fallback",
  },
  {
    id: "S9",
    kind: "dispute",
    desc: "verdict-flip: R0 seller → buyer appeals (2C) → R1 buyer → publisher appeals (4C) → R2 seller",
    priceCents: 1500n,
    rounds: [
      { votes: { admin: 1n, ai1: 1n, ai2: 1n }, expectRuling: 1, appeal: "buyer-majority" },
      { votes: { admin: 2n, ai1: 2n, ai2: 2n }, expectRuling: 2, appeal: "publisher-majority" },
      { votes: { admin: 1n, ai1: 1n, ai2: 1n }, expectRuling: 1 },
    ],
    terminal: "finalize-majority",
  },
  {
    id: "S10",
    kind: "dispute",
    desc: "R0 buyer-win → publisher appeals (2C) → R1 tie → abandoned → 50/50 fallback at round 1",
    priceCents: 1600n,
    rounds: [
      { votes: { admin: 2n, ai1: 2n, ai2: 2n }, expectRuling: 2, appeal: "publisher-majority" },
      { votes: {}, expectRuling: 0 },
    ],
    terminal: "fallback",
  },
  {
    id: "S11",
    kind: "dispute",
    desc: "terminal-round tie: R0 seller → 2C → R1 buyer → 4C → R2 zero votes → immediate 50/50 fallback",
    priceCents: 1700n,
    rounds: [
      { votes: { admin: 1n, ai1: 1n, ai2: 1n }, expectRuling: 1, appeal: "buyer-majority" },
      { votes: { admin: 2n, ai1: 2n, ai2: 2n }, expectRuling: 2, appeal: "publisher-majority" },
      { votes: {}, expectRuling: 0 },
    ],
    terminal: "fallback",
  },
  {
    id: "S12",
    kind: "s12",
    desc: "infinite demo listing: sibling escrows, decrypt E2E, publisher-win dispute (no slash)",
  },
  {
    id: "SG",
    kind: "spot-giftcard",
    desc: "gift-card demo: publisher-side decrypt E2E (no purchase — single copy)",
  },
  {
    id: "SA",
    kind: "spot-artwork",
    desc: "artwork demo: ephemeral-buyer purchase + decrypt E2E + rating",
  },
];

interface Ctx {
  hre: HardhatRuntimeEnvironment;
  gate: FHEListingsGate;
  gateAddr: string;
  court: JurorCourt;
  courtAddr: string;
  voters: CourtVoters;
  publisher: Awaited<ReturnType<typeof deployerPublisherProxy>>;
  buyer: Wallet;
  deployerAddr: string;
  /** EscrowLib's interface — its events (EscrowCompleted/EscrowResolved/
   *  FundsQueued) are emitted from the gate address via delegatecall but are
   *  NOT part of the gate ABI, so they need the library ABI to parse. */
  escrowLibIface: import("ethers").Interface;
}

interface ScenarioResult {
  id: string;
  desc: string;
  status: "pass" | "fail" | "skipped";
  durationMs?: number;
  error?: string;
  detail?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Balance snapshot / assertion helpers
// ---------------------------------------------------------------------------

async function snapshotPending(
  gate: FHEListingsGate,
  addresses: string[],
): Promise<Map<string, bigint>> {
  const snap = new Map<string, bigint>();
  for (const addr of addresses) {
    snap.set(addr.toLowerCase(), await gate.getPendingBalance(addr));
  }
  return snap;
}

async function assertPendingDeltas(
  gate: FHEListingsGate,
  before: Map<string, bigint>,
  expected: Map<string, bigint>,
  labelOf: Map<string, string>,
): Promise<Record<string, string>> {
  const lines: Record<string, string> = {};
  const problems: string[] = [];
  for (const [addr, want] of expected) {
    const pre = before.get(addr);
    if (pre === undefined) throw new Error(`no pre-snapshot for ${addr}`);
    const post = await gate.getPendingBalance(addr);
    const got = post - pre;
    const label = labelOf.get(addr) ?? addr;
    lines[label] = `expected +${want} got +${got}`;
    if (got !== want) problems.push(`${label}: expected +${want} wei, got +${got} wei`);
  }
  if (problems.length > 0) {
    throw new Error(`pendingWithdrawals deltas mismatch:\n  ${problems.join("\n  ")}`);
  }
  return lines;
}

function partyAddresses(ctx: Ctx): {
  addressOf: Record<Role, string>;
  labelOf: Map<string, string>;
} {
  const addressOf: Record<Role, string> = {
    buyer: ctx.buyer.address,
    seller: ctx.deployerAddr,
    admin: ctx.voters.admin.wallet,
    ai1: ctx.voters.ai1.wallet,
    ai2: ctx.voters.ai2.wallet,
  };
  const labelOf = new Map<string, string>();
  labelOf.set(ctx.buyer.address.toLowerCase(), "buyer");
  labelOf.set(ctx.deployerAddr.toLowerCase(), "seller+admin");
  labelOf.set(ctx.voters.ai1.wallet.toLowerCase(), "ai1");
  labelOf.set(ctx.voters.ai2.wallet.toLowerCase(), "ai2");
  return { addressOf, labelOf };
}

// ---------------------------------------------------------------------------
// Throwaway listing + dispute plumbing
// ---------------------------------------------------------------------------

async function createThrowawayListing(
  ctx: Ctx,
  spec: { id: string; priceCents: bigint },
): Promise<{ listingIdx: bigint; C: bigint; D: bigint; stake: bigint }> {
  const { hre, gate, gateAddr, publisher } = ctx;
  const { ethers, fhevm } = hre;
  const [deployer] = await ethers.getSigners();
  const snap = await computeSnapshots(hre, gate, spec.priceCents);
  const suffix = Date.now().toString().slice(-6);

  await ensureBalanceForCall(
    hre,
    deployer,
    publisher.burner.address,
    snap.stakeWei,
    CREATE_GAS_BUDGET,
    "publisher burner",
  );
  const enc = await fhevm
    .createEncryptedInput(gateAddr, publisher.proxyAddr)
    .add128(BigInt(`0x${suffix}1`))
    .encrypt();
  const createData = gate.interface.encodeFunctionData("createListing", [
    ethers.encodeBytes32String(`Lifecycle ${spec.id} ${suffix}`),
    spec.priceCents,
    0, // NumCopiesCategory.One
    0, // ReleaseStrategy.SoftFinality
    1,
    enc.handles[0] as unknown as string,
    enc.inputProof as unknown as string,
    "0x000000000000000000000001",
    ethers.keccak256(ethers.toUtf8Bytes(`lifecycle-${spec.id}-${suffix}`)),
    `ipfs://lifecycle-${spec.id}-${suffix}`,
  ]);
  const receipt = await (
    await publisher.proxy.executeBatch([{ to: gateAddr, value: snap.stakeWei, data: createData }], {
      value: snap.stakeWei,
    })
  ).wait();
  const listingIdx = parseEventArg(
    gate.interface,
    receipt!.logs,
    gateAddr,
    "ListingPosted",
    "listingIdx",
  );
  const listing = await gate.getListing(listingIdx);
  console.log(
    `   throwaway listing ${listingIdx} (stake ${ethers.formatEther(listing.stakedWei)} ETH)`,
  );
  return {
    listingIdx,
    C: BigInt(listing.snapshotCourtCostWei),
    D: BigInt(listing.snapshotDeterrenceWei),
    stake: BigInt(listing.stakedWei),
  };
}

async function raiseDisputeAsBuyer(
  ctx: Ctx,
  escrowId: bigint,
  feeWei: bigint,
  buyer: Wallet,
): Promise<bigint> {
  const { hre, gate, gateAddr } = ctx;
  console.log(
    `   raising dispute on escrow ${escrowId} (fee ${hre.ethers.formatEther(feeWei)} ETH)...`,
  );
  const receipt = await (
    await gate.connect(buyer).raiseDispute(escrowId, 0, "ar://evidence", { value: feeWei })
  ).wait();
  return parseEventArg(gate.interface, receipt!.logs, gateAddr, "Dispute", "_disputeID");
}

/// Best-effort recovery for a scenario that failed mid-dispute — drive the
/// escrow to SOME terminal so no funds stay locked, without asserting.
async function settleAbandonedBestEffort(
  ctx: Ctx,
  escrowId: bigint,
  disputeId: bigint,
): Promise<void> {
  const { hre, gate, court, voters } = ctx;
  const [deployer] = await hre.ethers.getSigners();
  try {
    if ((await court.disputes(disputeId)).status === DISPUTE_WAITING) {
      await finalizeRound(hre, court, voters, disputeId);
    }
    const escrow = await gate.getEscrow(escrowId);
    if (escrow.status === STATUS.AwaitingFinalization) {
      await waitForChainTime(hre, BigInt(escrow.retrialDeadline), "recovery: appeal window");
      await (await gate.connect(deployer).finalizeIfAppealWindowClosed(escrowId)).wait();
    } else if (escrow.status === STATUS.AwaitingRetrial) {
      await waitForChainTime(hre, BigInt(escrow.retrialDeadline), "recovery: retrial window");
      const round = Number(await court.getAppealRound(disputeId));
      if (round === 0) {
        await (await gate.connect(deployer).triggerDefaultFinalization(escrowId)).wait();
      } else {
        await (await gate.connect(deployer).executeAppealFallback(escrowId)).wait();
      }
    }
    console.log(`   [recovery] escrow ${escrowId} settled`);
  } catch (error) {
    console.log(
      `   [recovery] escrow ${escrowId} NOT settled: ${error instanceof Error ? error.message.slice(0, 160) : error}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Scenario drivers
// ---------------------------------------------------------------------------

async function runHappyScenario(ctx: Ctx, spec: HappySpec): Promise<Record<string, unknown>> {
  const { hre, gate, gateAddr, buyer, deployerAddr } = ctx;
  const [deployer] = await hre.ethers.getSigners();
  const { listingIdx, stake } = await createThrowawayListing(ctx, spec);
  const { labelOf } = partyAddresses(ctx);
  const before = await snapshotPending(gate, [buyer.address, deployerAddr]);

  const { escrowId } = await buyListingAsBuyer(hre, gate, gateAddr, listingIdx, buyer);
  const escrow = await gate.getEscrow(escrowId);
  const A = BigInt(escrow.amount);

  let receipt;
  if (spec.kind === "happy-approve") {
    console.log(`   approveDelivery(rating ${spec.rating})...`);
    receipt = await (await gate.connect(buyer).approveDelivery(escrowId, spec.rating!)).wait();
  } else {
    await waitForChainTime(hre, BigInt(escrow.disputeDeadline), "dispute window close");
    console.log("   claimPassedDeadline...");
    receipt = await (await gate.connect(deployer).claimPassedDeadline(escrowId)).wait();
  }

  const completed = parseEvents(ctx.escrowLibIface, receipt!.logs, gateAddr, "EscrowCompleted");
  const wantRating = spec.kind === "happy-approve" ? BigInt(spec.rating!) : 255n;
  if (completed.length !== 1 || BigInt(completed[0].rating as bigint) !== wantRating) {
    throw new Error(`EscrowCompleted rating: expected ${wantRating}, got ${completed[0]?.rating}`);
  }

  // Seller nets the price plus the sold-out base refund (one-copy listing).
  const expected = new Map<string, bigint>([
    [buyer.address.toLowerCase(), 0n],
    [deployerAddr.toLowerCase(), A + stake],
  ]);
  const deltas = await assertPendingDeltas(gate, before, expected, labelOf);
  return { listingIdx: listingIdx.toString(), escrowId: escrowId.toString(), deltas };
}

async function runDisputeScenario(ctx: Ctx, spec: DisputeSpec): Promise<Record<string, unknown>> {
  const { hre, gate, gateAddr, court, courtAddr, voters, publisher, buyer, deployerAddr } = ctx;
  const [deployer] = await hre.ethers.getSigners();
  const { listingIdx, C, D, stake } = await createThrowawayListing(ctx, spec);
  const { addressOf, labelOf } = partyAddresses(ctx);

  // Pre-fund every window-racing wallet BEFORE any window opens: the buyer
  // (buy + dispute fee + worst-case 2C/4C appeals), the publisher burner
  // (worst-case 4C appeal), and the round-0 voter burners.
  const snap = await computeSnapshots(hre, gate, spec.priceCents);
  await ensureBalanceForCall(
    hre,
    deployer,
    buyer.address,
    (snap.listingCostWei * 101n) / 100n + (C + D) + 6n * C,
    BUYER_FLOW_GAS_BUDGET,
    "buyer wallet",
  );
  if (spec.rounds.some((r) => r.appeal === "publisher-majority")) {
    await ensureBalanceForCall(
      hre,
      deployer,
      publisher.burner.address,
      6n * C,
      CREATE_GAS_BUDGET,
      "publisher burner",
    );
  }
  await fundVoterBurners(hre, voters, spec.rounds[0].votes);

  const before = await snapshotPending(gate, [
    buyer.address,
    deployerAddr,
    voters.ai1.wallet,
    voters.ai2.wallet,
  ]);

  const { escrowId } = await buyListingAsBuyer(hre, gate, gateAddr, listingIdx, buyer);
  const escrowAtBuy = await gate.getEscrow(escrowId);
  const A = BigInt(escrowAtBuy.amount);
  const reservedCoverageWei = BigInt(escrowAtBuy.reservedCoverageWei);

  // Pre-encrypt round-0 ballots BEFORE the dispute opens the 60s window.
  let preEncrypted: Map<VoterName, Promise<EncryptedBallot>> | undefined = preEncryptRound(
    hre,
    courtAddr,
    voters,
    spec.rounds[0].votes,
  );
  const disputeId = await raiseDisputeAsBuyer(ctx, escrowId, C + D, buyer);
  console.log(`   dispute ${disputeId} opened`);

  const appeals: AppealAction[] = [];
  try {
    for (let i = 0; i < spec.rounds.length; i++) {
      const plan = spec.rounds[i];
      const dispute = await court.disputes(disputeId);
      if (dispute.status !== DISPUTE_WAITING) {
        throw new Error(`round ${i}: dispute not in Waiting (status ${dispute.status})`);
      }
      const round = Number(dispute.appealRound);
      if (round !== i) throw new Error(`round drift: chain at ${round}, plan at ${i}`);
      console.log(`   --- round ${i} ---`);
      if ((await chainNow(hre)) <= BigInt(dispute.voteDeadline)) {
        await castRoundVotes(
          hre,
          court,
          courtAddr,
          voters,
          disputeId,
          round,
          BigInt(dispute.voteDeadline),
          plan.votes,
          preEncrypted,
        );
      }
      preEncrypted = undefined;
      await finalizeRound(hre, court, voters, disputeId);
      const ruling = Number(await court.currentRuling(disputeId));
      if (ruling !== plan.expectRuling) {
        throw new Error(
          `round ${i}: ruling ${ruling} != expected ${plan.expectRuling} — likely a dropped ` +
            "vote (60s window); re-run with --only " +
            spec.id,
        );
      }

      if (plan.appeal) {
        const next = spec.rounds[i + 1];
        if (!next) throw new Error(`${spec.id}: appeal after final planned round`);
        // Encrypt the NEXT round's ballots before filing (the appeal opens a
        // fresh 60s vote window; the relayer trip must not eat it).
        preEncrypted = preEncryptRound(hre, courtAddr, voters, next.votes);
        await fundVoterBurners(hre, voters, next.votes);
        if (plan.appeal === "buyer-tie") {
          await (await buyerAppealTie(hre, gate, escrowId, buyer)).wait();
        } else if (plan.appeal === "buyer-majority") {
          await (await buyerAppealMajority(hre, gate, court, escrowId, disputeId, buyer)).wait();
          appeals.push({ appellant: "buyer", opensRound: i + 1 });
        } else {
          await (
            await publisherAppealMajority(
              hre,
              gate,
              gateAddr,
              court,
              escrowId,
              disputeId,
              publisher,
            )
          ).wait();
          appeals.push({ appellant: "publisher", opensRound: i + 1 });
        }
        console.log(`   appeal filed — round ${i + 1} open`);
      }
    }

    // Terminal settlement once the appeal/retrial window closes.
    const escrow = await gate.getEscrow(escrowId);
    const wantHolding =
      spec.terminal === "finalize-majority" ? STATUS.AwaitingFinalization : STATUS.AwaitingRetrial;
    if (escrow.status !== wantHolding) {
      throw new Error(
        `pre-terminal status ${ESCROW_STATUS[Number(escrow.status)]} != ${ESCROW_STATUS[Number(wantHolding)]}`,
      );
    }
    await waitForChainTime(hre, BigInt(escrow.retrialDeadline), "appeal window close");
    let receipt;
    if (spec.terminal === "finalize-majority") {
      console.log("   finalizeIfAppealWindowClosed...");
      receipt = await (await gate.connect(deployer).finalizeIfAppealWindowClosed(escrowId)).wait();
    } else if (spec.terminal === "default") {
      console.log("   triggerDefaultFinalization...");
      receipt = await (await gate.connect(deployer).triggerDefaultFinalization(escrowId)).wait();
    } else {
      console.log("   executeAppealFallback...");
      receipt = await (await gate.connect(deployer).executeAppealFallback(escrowId)).wait();
    }

    // Expected credits from the ledger mirror.
    const lastRound = spec.rounds[spec.rounds.length - 1];
    const finalRuling = spec.terminal === "finalize-majority" ? lastRound.expectRuling : 0;
    const finalMajority = VOTER_NAMES.filter(
      (n) => lastRound.votes[n] !== undefined && Number(lastRound.votes[n]) === finalRuling,
    );
    const expected: ExpectedCredits = computeExpected({
      A,
      C,
      D,
      stake,
      soldOut: true,
      reservedCoverageWei,
      // Sole escrow: the only reservation on the listing is this escrow's
      // own, so the free base at settle is everything above it.
      freeBaseWei: stake - reservedCoverageWei,
      appeals,
      terminal: spec.terminal,
      finalRuling: finalRuling as 0 | 1 | 2,
      finalMajority,
    });
    const deltas = await assertPendingDeltas(
      gate,
      before,
      expectedByAddress(expected, addressOf),
      labelOf,
    );

    // Event + terminal-state cross-checks.
    const postEscrow = await gate.getEscrow(escrowId);
    const wantStatus =
      spec.terminal === "finalize-majority" && finalRuling === 2
        ? STATUS.DisputeEndedBuyerWon
        : STATUS.DisputeEndedPublisherWon;
    if (postEscrow.status !== wantStatus) {
      throw new Error(
        `terminal status ${ESCROW_STATUS[Number(postEscrow.status)]} != ${ESCROW_STATUS[Number(wantStatus)]}`,
      );
    }
    if (spec.terminal === "finalize-majority") {
      const eventName = finalRuling === 2 ? "StakeSlashed" : "BuyerFeeSlashed";
      const events = parseEvents(gate.interface, receipt!.logs, gateAddr, eventName);
      const arg = events[0]?.slashedWei;
      if (events.length !== 1 || BigInt(arg as bigint) !== expected.slashedWei!) {
        throw new Error(
          `${eventName}: expected ${expected.slashedWei}, got ${events.length ? arg : "none"}`,
        );
      }
    } else if (spec.terminal === "default") {
      if (parseEvents(gate.interface, receipt!.logs, gateAddr, "DefaultFinalized").length !== 1) {
        throw new Error("DefaultFinalized event missing");
      }
    } else {
      if (parseEvents(gate.interface, receipt!.logs, gateAddr, "FallbackSettled").length !== 1) {
        throw new Error("FallbackSettled event missing");
      }
    }
    const gotFallback = await gate.wasFallback(escrowId);
    if (gotFallback !== (spec.terminal === "fallback")) {
      throw new Error(`wasFallback ${gotFallback} != ${spec.terminal === "fallback"}`);
    }

    return {
      listingIdx: listingIdx.toString(),
      escrowId: escrowId.toString(),
      disputeId: disputeId.toString(),
      feeStoreDelta: expected.feeStore.toString(),
      deltas,
    };
  } catch (error) {
    await settleAbandonedBestEffort(ctx, escrowId, disputeId);
    throw error;
  }
}

// --- Demo-listing scenarios -------------------------------------------------

interface FixturePrivate {
  key: string;
  republish: {
    publicMdBase64: string;
    privateFile: { fileName: string; contentType: string; base64: string };
  };
}

async function loadDemoExpectations(
  hre: HardhatRuntimeEnvironment,
): Promise<
  Map<
    string,
    ExpectedPrivateFile & { listingIdx: bigint; manifestId: string; releaseStrategy: number }
  >
> {
  const seedOut = await readSeedOutput(hre.network.name);
  if (!seedOut) throw new Error("no demo-seed run-output — run task:seed-demo-listings first");
  const fixturePath = path.resolve(__dirname, "data/demo-listings.json");
  const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as { listings: FixturePrivate[] };
  const out = new Map<
    string,
    ExpectedPrivateFile & { listingIdx: bigint; manifestId: string; releaseStrategy: number }
  >();
  for (const seeded of seedOut.listings) {
    const fix = fixture.listings.find((l) => l.key === seeded.key);
    if (!fix) throw new Error(`fixture missing key ${seeded.key}`);
    out.set(seeded.key, {
      listingIdx: BigInt(seeded.listingIdx),
      manifestId: seeded.manifestId,
      releaseStrategy: seeded.releaseStrategy,
      aesKeyHex: seeded.aesKeyHex,
      ivHex: seeded.ivHex,
      fileName: seeded.fileName,
      contentType: seeded.contentType,
      fileBase64: fix.republish.privateFile.base64,
    });
  }
  return out;
}

/// Fund a fresh ephemeral wallet, run `fn`, then drain its pending
/// withdrawals + sweep its remaining balance back to the deployer.
async function withEphemeralBuyer<T>(
  ctx: Ctx,
  label: string,
  fn: (wallet: Wallet) => Promise<T>,
): Promise<T> {
  const { hre, gate } = ctx;
  const { ethers } = hre;
  const [deployer] = await ethers.getSigners();
  const wallet = ethers.Wallet.createRandom().connect(ethers.provider) as unknown as Wallet;
  console.log(`   ephemeral ${label}: ${wallet.address}`);
  try {
    return await fn(wallet);
  } finally {
    try {
      if ((await gate.getPendingBalance(wallet.address)) > 0n) {
        await (await gate.connect(wallet).withdrawFromEscrow()).wait();
      }
      const bal = await ethers.provider.getBalance(wallet.address);
      const feeData = await ethers.provider.getFeeData();
      const maxFee = feeData.maxFeePerGas ?? ethers.parseUnits("30", "gwei");
      const cost = 21000n * maxFee * 2n;
      if (bal > cost) {
        await (
          await wallet.sendTransaction({
            to: deployer.address,
            value: bal - cost,
            gasLimit: 21000n,
            maxFeePerGas: maxFee,
          })
        ).wait();
      }
    } catch (error) {
      console.log(
        `   [sweep] ephemeral ${label} not fully swept (${wallet.address}): ` +
          `${error instanceof Error ? error.message.slice(0, 120) : error}`,
      );
    }
  }
}

async function runS12(ctx: Ctx): Promise<Record<string, unknown>> {
  const { hre, gate, gateAddr, court, courtAddr, voters, deployerAddr } = ctx;
  const [deployer] = await hre.ethers.getSigners();
  const demos = await loadDemoExpectations(hre);
  const inv = demos.get("investment");
  if (!inv) throw new Error("investment demo listing missing from seed run-output");
  const listingIdx = inv.listingIdx;
  const listing = await gate.getListing(listingIdx);
  if (Number(listing.copies) !== 2) throw new Error("investment listing is not Infinite");
  const C = BigInt(listing.snapshotCourtCostWei);
  const D = BigInt(listing.snapshotDeterrenceWei);
  const stake = BigInt(listing.stakedWei);
  const reserved0 = BigInt(await gate.reservedStakeWei(listingIdx));
  const live0 = Number(listing.liveEscrowCount);

  return withEphemeralBuyer(ctx, "buyer-A", (buyerA) =>
    withEphemeralBuyer(ctx, "buyer-B", async (buyerB) => {
      const { labelOf } = partyAddresses(ctx);
      labelOf.set(buyerA.address.toLowerCase(), "buyerA");
      labelOf.set(buyerB.address.toLowerCase(), "buyerB");
      const before = await snapshotPending(gate, [
        buyerA.address,
        buyerB.address,
        deployerAddr,
        voters.ai1.wallet,
        voters.ai2.wallet,
      ]);

      // esc-A: real purchase + the full buyer decrypt E2E on the demo
      // listing. Buyer-A demands a REAL coverage floor (the whole free
      // grantable, capped at one slash-worth) so the sibling reservation
      // accounting is exercised non-trivially — floor-0 buys reserve 0.
      const freeStake0 = stake - reserved0;
      const floorA = freeStake0 < C + D ? freeStake0 : C + D;
      if (floorA === 0n) {
        console.log(
          "   WARNING: free stake is 0 — S12's sibling-reservation check degenerates to floor-0",
        );
      }
      const { escrowId: escrowA } = await buyListingAsBuyer(
        hre,
        gate,
        gateAddr,
        listingIdx,
        buyerA,
        floorA,
      );
      const escA = await gate.getEscrow(escrowA);
      const reservedA = BigInt(escA.reservedCoverageWei);
      if (reservedA !== floorA) {
        throw new Error(`esc-A reservedCoverageWei ${reservedA} != demanded floor ${floorA}`);
      }
      const afterA = BigInt(await gate.reservedStakeWei(listingIdx));
      if (afterA !== reserved0 + reservedA) {
        throw new Error(`reservedStakeWei after buy A: ${afterA} != ${reserved0 + reservedA}`);
      }
      await assertBuyerDecryptsListing(
        hre,
        gate,
        gateAddr,
        listingIdx,
        buyerA,
        inv.manifestId,
        inv,
      );

      // esc-B: sibling purchase from a second wallet (SenderAlreadyBoughtIt
      // forbids a same-wallet re-buy) + a publisher-win dispute — no slash.
      const { escrowId: escrowB } = await buyListingAsBuyer(
        hre,
        gate,
        gateAddr,
        listingIdx,
        buyerB,
      );
      const escB = await gate.getEscrow(escrowB);
      const reservedB = BigInt(escB.reservedCoverageWei);
      const afterB = BigInt(await gate.reservedStakeWei(listingIdx));
      if (afterB !== reserved0 + reservedA + reservedB) {
        throw new Error(
          `reservedStakeWei after buy B: ${afterB} != ${reserved0 + reservedA + reservedB}`,
        );
      }
      console.log(`   sibling coverage: esc-A reserved ${reservedA}, esc-B reserved ${reservedB}`);

      await ensureBalanceForCall(
        hre,
        deployer,
        buyerB.address,
        C + D,
        BUYER_FLOW_GAS_BUDGET,
        "buyer-B",
      );
      await fundVoterBurners(hre, voters, { admin: 1n, ai1: 1n, ai2: 1n });
      const pre = preEncryptRound(hre, courtAddr, voters, { admin: 1n, ai1: 1n, ai2: 1n });
      const disputeId = await raiseDisputeAsBuyer(ctx, escrowB, C + D, buyerB);
      try {
        const dispute = await court.disputes(disputeId);
        await castRoundVotes(
          hre,
          court,
          courtAddr,
          voters,
          disputeId,
          0,
          BigInt(dispute.voteDeadline),
          { admin: 1n, ai1: 1n, ai2: 1n },
          pre,
        );
        await finalizeRound(hre, court, voters, disputeId);
        const ruling = Number(await court.currentRuling(disputeId));
        if (ruling !== 1)
          throw new Error(`S12 ruling ${ruling} != 1 (vote drop?) — re-run --only S12`);

        const escrowPre = await gate.getEscrow(escrowB);
        await waitForChainTime(hre, BigInt(escrowPre.retrialDeadline), "appeal window close");
        const receipt = await (
          await gate.connect(deployer).finalizeIfAppealWindowClosed(escrowB)
        ).wait();
        const slashEvents = parseEvents(gate.interface, receipt!.logs, gateAddr, "BuyerFeeSlashed");
        if (slashEvents.length !== 1) throw new Error("BuyerFeeSlashed missing on S12 seller-win");

        // esc-A settles happily with a rating AFTER the dispute (order also
        // proves an in-flight sibling dispute doesn't block approvals).
        console.log("   approveDelivery(9) on esc-A...");
        await (await gate.connect(buyerA).approveDelivery(escrowA, 9)).wait();

        // Combined expected deltas across both settlements. The demo listing
        // stays Active (Infinite) → NO sold-out refund; a seller-win leaves
        // the base stake untouched.
        const expectedB = computeExpected({
          A: BigInt(escB.amount),
          C,
          D,
          stake,
          soldOut: false,
          reservedCoverageWei: reservedB,
          // esc-A (still live) holds its reservation, so esc-B's free base
          // is whatever the floor-A demand left over (unused on seller-win).
          freeBaseWei: stake - reserved0 - reservedA - reservedB,
          appeals: [],
          terminal: "finalize-majority",
          finalRuling: 1,
          finalMajority: [...VOTER_NAMES],
        });
        const expected = new Map<string, bigint>();
        const put = (addr: string, wei: bigint) =>
          expected.set(addr.toLowerCase(), (expected.get(addr.toLowerCase()) ?? 0n) + wei);
        for (const [role, wei] of expectedB.perRole) {
          const addr =
            role === "buyer"
              ? buyerB.address
              : role === "seller"
                ? deployerAddr
                : voters[role as VoterName].wallet;
          put(addr, wei);
        }
        put(buyerA.address, 0n);
        put(deployerAddr, BigInt(escA.amount)); // esc-A approve credits the seller
        const deltas = await assertPendingDeltas(gate, before, expected, labelOf);

        // Post-state: reservations fully released, base intact, still Active.
        const post = await gate.getListing(listingIdx);
        const reservedPost = BigInt(await gate.reservedStakeWei(listingIdx));
        if (reservedPost !== reserved0)
          throw new Error(`reservedStakeWei not released: ${reservedPost}`);
        if (BigInt(post.stakedWei) !== stake)
          throw new Error(`demo stake changed: ${post.stakedWei} != ${stake}`);
        if (Number(post.status) !== 0) throw new Error("demo listing no longer Active");
        if (Number(post.liveEscrowCount) !== live0) throw new Error("liveEscrowCount not restored");

        return {
          listingIdx: listingIdx.toString(),
          escrowA: escrowA.toString(),
          escrowB: escrowB.toString(),
          disputeId: disputeId.toString(),
          reservedA: reservedA.toString(),
          reservedB: reservedB.toString(),
          deltas,
        };
      } catch (error) {
        await settleAbandonedBestEffort(ctx, escrowB, disputeId);
        try {
          await (await gate.connect(buyerA).approveDelivery(escrowA, 9)).wait();
        } catch {
          // best-effort — recovery logged by the sweep
        }
        throw error;
      }
    }),
  );
}

async function runSpotGiftcard(ctx: Ctx): Promise<Record<string, unknown>> {
  const { hre, gate, gateAddr } = ctx;
  const [deployer] = await hre.ethers.getSigners();
  const demos = await loadDemoExpectations(hre);
  const gift = demos.get("giftcard");
  if (!gift) throw new Error("giftcard demo listing missing from seed run-output");

  // A purchase would consume the single copy and mark the demo listing Sold —
  // verify the crypto pipeline through the PUBLISHER's create-time ACL
  // instead (`FHE.allow(keyCt, publisher)` at createListing).
  const listing = await gate.getListing(gift.listingIdx);
  console.log("   publisher-side userDecrypt of the gift-card AES key...");
  const aesKey = await userDecryptAesKey(
    hre,
    gateAddr,
    listing.keyCt,
    deployer as unknown as Wallet,
  );
  const aesKeyHex = `0x${Buffer.from(aesKey).toString("hex")}`;
  if (aesKeyHex !== gift.aesKeyHex.toLowerCase()) {
    throw new Error(`recovered AES key ${aesKeyHex} != seeded ${gift.aesKeyHex}`);
  }
  const blob = await fetchPrivateEnc(gift.manifestId);
  const recovered = stripFileHeader(await decryptPrivate({ key: aesKey, blob }));
  const expectedBytes = Buffer.from(gift.fileBase64, "base64");
  if (
    recovered.fileName !== gift.fileName ||
    recovered.contentType !== gift.contentType ||
    !Buffer.from(recovered.bytes).equals(expectedBytes)
  ) {
    throw new Error("gift-card private payload mismatch after decrypt");
  }
  console.log(
    `   gift-card payload byte-verified (${recovered.bytes.length} B) — copy left unsold`,
  );
  return { listingIdx: gift.listingIdx.toString(), mode: "publisher-decrypt" };
}

async function runSpotArtwork(ctx: Ctx): Promise<Record<string, unknown>> {
  const { hre, gate, gateAddr, deployerAddr } = ctx;
  const demos = await loadDemoExpectations(hre);
  const art = demos.get("artwork");
  if (!art) throw new Error("artwork demo listing missing from seed run-output");

  return withEphemeralBuyer(ctx, "artwork buyer", async (buyer) => {
    const before = await snapshotPending(gate, [deployerAddr, buyer.address]);
    const { escrowId, boughtAtBlock } = await buyListingAsBuyer(
      hre,
      gate,
      gateAddr,
      art.listingIdx,
      buyer,
    );
    void boughtAtBlock; // all demo listings are SoftFinality — ACL at buy
    await assertBuyerDecryptsListing(
      hre,
      gate,
      gateAddr,
      art.listingIdx,
      buyer,
      art.manifestId,
      art,
    );
    const escrow = await gate.getEscrow(escrowId);
    console.log("   approveDelivery(10)...");
    await (await gate.connect(buyer).approveDelivery(escrowId, 10)).wait();

    const labelOf = new Map<string, string>([
      [deployerAddr.toLowerCase(), "seller"],
      [buyer.address.toLowerCase(), "buyer"],
    ]);
    // N-copy listing with copies remaining stays Active → no sold-out refund.
    const expected = new Map<string, bigint>([
      [deployerAddr.toLowerCase(), BigInt(escrow.amount)],
      [buyer.address.toLowerCase(), 0n],
    ]);
    const deltas = await assertPendingDeltas(gate, before, expected, labelOf);
    return { listingIdx: art.listingIdx.toString(), escrowId: escrowId.toString(), deltas };
  });
}

// ---------------------------------------------------------------------------
// Task entry
// ---------------------------------------------------------------------------

task(
  "task:lifecycle-sepolia",
  "Runs the post-deploy listing-lifecycle covering set with credit assertions",
)
  .addOptionalParam("only", "Comma-separated scenario ids to run (e.g. S4,S9)")
  .addOptionalParam("from", "Run scenarios starting at this id")
  .addOptionalParam("skip", "Comma-separated scenario ids to skip")
  .addFlag("bail", "Stop at the first failing scenario")
  .addFlag("list", "Print the scenario table and exit")
  .setAction(async function (taskArguments: TaskArguments, hre: HardhatRuntimeEnvironment) {
    const { ethers, deployments, fhevm } = hre;

    if (taskArguments.list) {
      for (const s of SCENARIOS) console.log(`${s.id.padEnd(4)} ${s.desc}`);
      return;
    }
    if (hre.network.name !== "sepolia") {
      throw new Error("task:lifecycle-sepolia targets Sepolia (relayer + Turbo + real windows).");
    }
    await fhevm.initializeCLIApi();

    // Scenario selection.
    let selected = [...SCENARIOS];
    if (taskArguments.from) {
      const at = selected.findIndex((s) => s.id === taskArguments.from);
      if (at < 0) throw new Error(`--from ${taskArguments.from}: unknown id`);
      selected = selected.slice(at);
    }
    if (taskArguments.only) {
      const ids = new Set((taskArguments.only as string).split(",").map((s) => s.trim()));
      selected = selected.filter((s) => ids.has(s.id));
      if (selected.length === 0) throw new Error(`--only matched nothing`);
    }
    if (taskArguments.skip) {
      const ids = new Set((taskArguments.skip as string).split(",").map((s) => s.trim()));
      selected = selected.filter((s) => !ids.has(s.id));
    }

    // Context.
    const buyerKey = process.env.SEED_BUYER_KEY;
    if (!buyerKey) throw new Error("SEED_BUYER_KEY missing from the environment.");
    const [deployer] = await ethers.getSigners();
    const buyer = new ethers.Wallet(buyerKey, ethers.provider);
    if (buyer.address === deployer.address)
      throw new Error("SEED_BUYER_KEY must differ from the deployer.");

    const gateAddr = (await deployments.get("FHEListingsGate")).address;
    const courtAddr = (await deployments.get("JurorCourt")).address;
    const gate = (await ethers.getContractAt(
      "FHEListingsGate",
      gateAddr,
    )) as unknown as FHEListingsGate;
    const court = (await ethers.getContractAt("JurorCourt", courtAddr)) as unknown as JurorCourt;
    const registry = (await ethers.getContractAt(
      "BurnerRegistry",
      (await deployments.get("BurnerRegistry")).address,
    )) as unknown as BurnerRegistry;
    const factory = (await ethers.getContractAt(
      "BurnerProxyFactory",
      (await deployments.get("BurnerProxyFactory")).address,
    )) as unknown as BurnerProxyFactory;
    const voters = await buildVoters(hre, court, registry, factory);
    const publisher = await deployerPublisherProxy(hre, registry, factory);
    const escrowLibIface = new ethers.Interface(
      (await hre.artifacts.readArtifact("EscrowLib")).abi,
    );
    const ctx: Ctx = {
      hre,
      gate,
      gateAddr,
      court,
      courtAddr,
      voters,
      publisher,
      buyer,
      deployerAddr: deployer.address,
      escrowLibIface,
    };

    // Pre-flight: a conservative float estimate (stakes + prices + fees +
    // worst-case appeals + gas). Everything but gas and feeStore returns via
    // withdrawals, but the deployer must FLOAT it all sequentially.
    let estimate = ethers.parseEther("0.05"); // gas headroom
    for (const s of selected) {
      if (s.kind === "dispute" || s.kind === "happy-approve" || s.kind === "happy-timeout") {
        const snap = await computeSnapshots(hre, gate, (s as DisputeSpec | HappySpec).priceCents);
        // stakeWei appears twice on purpose: the listing stake float AND the
        // buyer's dispute fee (C + D == stakeWei); 6C covers worst-case
        // appeal stakes (2C + 4C).
        estimate += snap.stakeWei + snap.listingCostWei + snap.stakeWei + 6n * snap.courtCostWei;
      } else {
        estimate += ethers.parseEther("0.05");
      }
    }
    const balance = await ethers.provider.getBalance(deployer.address);
    console.log(
      `Deployer float check: balance ${ethers.formatEther(balance)} ETH, ` +
        `estimated worst-case float ${ethers.formatEther(estimate)} ETH`,
    );
    if (balance < estimate) {
      throw new Error(
        `Deployer balance ${ethers.formatEther(balance)} ETH below the estimated ` +
          `${ethers.formatEther(estimate)} ETH float — top up before running.`,
      );
    }
    const balanceBefore = balance;

    // Run.
    const results: ScenarioResult[] = [];
    for (const spec of selected) {
      console.log(`\n=== ${spec.id}: ${spec.desc} ===`);
      const started = Date.now();
      try {
        let detail: Record<string, unknown>;
        if (spec.kind === "happy-approve" || spec.kind === "happy-timeout") {
          detail = await runHappyScenario(ctx, spec);
        } else if (spec.kind === "dispute") {
          detail = await runDisputeScenario(ctx, spec);
        } else if (spec.kind === "s12") {
          detail = await runS12(ctx);
        } else if (spec.kind === "spot-giftcard") {
          detail = await runSpotGiftcard(ctx);
        } else {
          detail = await runSpotArtwork(ctx);
        }
        results.push({
          id: spec.id,
          desc: spec.desc,
          status: "pass",
          durationMs: Date.now() - started,
          detail,
        });
        console.log(`=== ${spec.id} PASS (${Math.round((Date.now() - started) / 1000)}s) ===`);
      } catch (error) {
        // Some wrapped errors (plugin/provider) carry an empty `.message` —
        // fall through to the stack so failures are always diagnosable.
        const message =
          error instanceof Error
            ? error.message || error.stack || JSON.stringify(error)
            : String(error);
        results.push({
          id: spec.id,
          desc: spec.desc,
          status: "fail",
          durationMs: Date.now() - started,
          error: message,
        });
        console.log(`=== ${spec.id} FAIL: ${message} ===`);
        if (taskArguments.bail) break;
      }
    }

    // Sweep: drain every controlled party's pendingWithdrawals.
    console.log("\nSweeping pendingWithdrawals...");
    const sweepTargets: [string, Wallet | typeof deployer][] = [
      ["deployer", deployer],
      ["buyer", buyer],
      ["ai1-wallet", new ethers.Wallet(process.env.AI_ORACLE_VOTER_1_KEY!, ethers.provider)],
      ["ai2-wallet", new ethers.Wallet(process.env.AI_ORACLE_VOTER_2_KEY!, ethers.provider)],
    ];
    for (const [label, wallet] of sweepTargets) {
      const pending = await gate.getPendingBalance(wallet.address);
      if (pending === 0n) continue;
      try {
        if (label !== "deployer") {
          await ensureBalanceForCall(hre, deployer, wallet.address, 0n, 150_000n, label);
        }
        await (await gate.connect(wallet as Wallet).withdrawFromEscrow()).wait();
        console.log(`   ${label}: withdrew ${ethers.formatEther(pending)} ETH`);
      } catch (error) {
        console.log(
          `   ${label}: withdraw failed (${error instanceof Error ? error.message.slice(0, 100) : error})`,
        );
      }
    }

    const balanceAfter = await ethers.provider.getBalance(deployer.address);
    const passed = results.filter((r) => r.status === "pass").length;
    const failed = results.filter((r) => r.status === "fail").length;

    const report = {
      network: hre.network.name,
      gate: gateAddr,
      court: courtAddr,
      startedAtISO: new Date(
        Date.now() - results.reduce((s, r) => s + (r.durationMs ?? 0), 0),
      ).toISOString(),
      finishedAtISO: new Date().toISOString(),
      passed,
      failed,
      deployerNetCostEth: ethers.formatEther(balanceBefore - balanceAfter),
      results,
    };
    const reportPath = path.resolve(__dirname, `data/.lifecycle-report.${Date.now()}.json`);
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");

    console.log(`\n${"=".repeat(60)}`);
    for (const r of results) {
      console.log(
        `  ${r.status === "pass" ? "✔" : "✘"} ${r.id.padEnd(4)} ${r.desc}${r.error ? ` — ${r.error.slice(0, 120)}` : ""}`,
      );
    }
    console.log(`${passed} passed, ${failed} failed. Report: ${reportPath}`);
    console.log(
      `Deployer net cost (gas + feeStore + unswept dust): ${report.deployerNetCostEth} ETH`,
    );
    if (failed > 0) throw new Error(`${failed} scenario(s) failed — see report`);
  });
