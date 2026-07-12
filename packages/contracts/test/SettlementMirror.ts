import {
  BurnerProxy,
  BurnerProxyFactory,
  BurnerRegistry,
  FHEListingsGate,
  JurorCourt,
  JurorCourt__factory,
  MockV3Aggregator,
} from "../types";
import {
  computeExpected,
  expectedByAddress,
  type AppealAction,
  type ExpectedCredits,
  type Role,
  type Terminal,
} from "../tasks/lib/settlementAssert";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ContractTransactionReceipt } from "ethers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import {
  CourtVoters,
  CreateListingArgs,
  TEST_IV,
  TEST_MANIFEST_ID,
  TEST_WINDOWS,
  createListingViaProxy,
  deployBurnerStack,
  deployGateFactory,
  deployMockAggregator,
  gateCtorArgs,
  ruleViaCourt,
  setupBurnerProxy,
  setupCourtVoters,
  wireArbitrable,
  wireBurnerProxyFactory,
  wireBurnerRegistry,
} from "./helpers";

/// ────────────────────────────────────────────────────────────────────────
/// SettlementMirror — CI pin for `tasks/lib/settlementAssert.ts`.
///
/// The live-Sepolia lifecycle harness (`tasks/lifecycleSepolia.ts`) asserts
/// wei-exact `pendingWithdrawals` deltas per role using a pure-TS "settlement
/// mirror" (`computeExpected` / `expectedByAddress`) — a line-for-line replica
/// of the on-chain SettlementLib/EscrowLib/FHEListingsGate settlement
/// bookkeeping. That mirror is only exercised against the deployed contracts on
/// Sepolia, so a contract change that silently diverges from the mirror would
/// go unnoticed until the next (slow, key-gated, real-ETH) live run.
///
/// This suite replays the harness-shaped dispute flows on the in-process fhevm
/// MOCK chain and asserts the mirror's PREDICTED per-address deltas equal the
/// ACTUAL on-chain `getPendingBalance` movements over each scenario — pinning
/// the mirror against contract drift on every `npx hardhat test`. Each `it`
/// reproduces one lifecycle covering-set scenario (S3/S4/S6/S9/S11-shape) on a
/// fresh one-copy fully-staked floor-0 throwaway listing, exactly like the
/// harness's disposable dispute listings.
///
/// Mock-vs-live differences that the mirror's `addressOf` aggregation absorbs:
/// on Sepolia the deployer is simultaneously the seller AND the `admin` juror,
/// so several roles share one address. Here seller (alice), buyer (bob), and
/// the three court voters (admin=deployer, ai1, ai2) are DISTINCT signers, so
/// every role maps 1:1 to its own address — a cleaner test of the per-role math
/// than the collapsed live topology.
/// ────────────────────────────────────────────────────────────────────────

enum NumCopiesCategory {
  One = 0,
  N = 1,
  Infinite = 2,
}
enum ReleaseStrategy {
  SoftFinality = 0,
}
enum CourtTier {
  Small = 0,
}
enum EscrowStatus {
  AwaitingRetrial = 4,
  DisputeEndedBuyerWon = 5,
  DisputeEndedPublisherWon = 6,
  AwaitingFinalization = 7,
}

/// The three v1 court voter roles, structurally identical to the mirror's
/// (non-re-exported) `VoterName` union — defined locally so this test never
/// pulls `tasks/lib/lifecycle.ts`'s runtime deps into the mock-chain build.
type VoterName = "admin" | "ai1" | "ai2";

const ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000n;
const WEI_PER_CENT = (1n * 10n ** 24n) / ETH_PRICE_IN_USD_8_DECIMALS;
const BASE_COURT_COST_WEI = 25n * 10n ** 14n;

function courtCostWeiFor(priceCents: bigint): bigint {
  return BASE_COURT_COST_WEI + ((priceCents * 3n) / 100n) * WEI_PER_CENT;
}
function deterrenceWeiFor(priceCents: bigint): bigint {
  return ((priceCents * 10n) / 100n) * WEI_PER_CENT;
}

type Signers = {
  deployer: HardhatEthersSigner; // admin juror / arbitrator / OG (feeStore recipient)
  alice: HardhatEthersSigner; // publisher (seller)
  bob: HardhatEthersSigner; // buyer
  ai1: HardhatEthersSigner;
  ai2: HardhatEthersSigner;
  aliceBurner: HardhatEthersSigner;
  adminBurner: HardhatEthersSigner;
  ai1Burner: HardhatEthersSigner;
  ai2Burner: HardhatEthersSigner;
};

async function deployGate(deployer: HardhatEthersSigner) {
  const factory = await deployGateFactory(deployer);
  const priceFeed = await deployMockAggregator(deployer);
  const contract = (await factory.deploy(
    ...gateCtorArgs(await priceFeed.getAddress()),
  )) as FHEListingsGate;

  const courtFactory = (await ethers.getContractFactory(
    "JurorCourt",
    deployer,
  )) as JurorCourt__factory;
  const courtContract = (await courtFactory.deploy(TEST_WINDOWS.voteWindow)) as JurorCourt;

  await contract.setArbitrator(await courtContract.getAddress());
  await wireArbitrable(deployer, contract, courtContract);
  return { contract, courtContract, priceFeed };
}

async function encryptKey(contractAddress: string, signerAddress: string, clearKey: bigint) {
  return fhevm.createEncryptedInput(contractAddress, signerAddress).add128(clearKey).encrypt();
}

describe("SettlementMirror — settlementAssert.ts pinned against the contracts", () => {
  let signers: Signers;
  let contract: FHEListingsGate;
  let contractAddress: string;
  let courtContract: JurorCourt;
  let courtAddress: string;

  let registry: BurnerRegistry;
  let factory: BurnerProxyFactory;
  let aliceProxy: BurnerProxy;
  let aliceProxyAddr: string;
  let voters: CourtVoters;
  let priceFeed: MockV3Aggregator;

  // Constants for the (single) price point every throwaway listing uses.
  const priceCents = 100_00n;
  let cc: bigint; // C — snapshotCourtCostWei
  let dt: bigint; // D — snapshotDeterrenceWei
  let stake: bigint; // C + D — fully-staked one-copy listing
  let costWei: bigint; // listing price → escrow.amount (A)

  before(async () => {
    const ethSigners = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[1],
      bob: ethSigners[2],
      ai1: ethSigners[3],
      ai2: ethSigners[4],
      aliceBurner: ethSigners[15],
      adminBurner: ethSigners[17],
      ai1Burner: ethSigners[18],
      ai2Burner: ethSigners[19],
    };
  });

  beforeEach(async () => {
    ({ contract, courtContract, priceFeed } = await deployGate(signers.deployer));
    contractAddress = await contract.getAddress();
    courtAddress = await courtContract.getAddress();
    ({ registry, factory } = await deployBurnerStack(signers.deployer));
    await wireBurnerRegistry(signers.deployer, registry, contract, courtContract);
    await wireBurnerProxyFactory(signers.deployer, factory, contract, courtContract);
    voters = await setupCourtVoters(
      registry,
      factory,
      courtContract,
      signers.deployer,
      signers.adminBurner,
      signers.ai1,
      signers.ai1Burner,
      signers.ai2,
      signers.ai2Burner,
    );
    ({ proxy: aliceProxy, proxyAddr: aliceProxyAddr } = await setupBurnerProxy(
      registry,
      factory,
      signers.alice,
      signers.aliceBurner,
    ));
    // The buyer (bob) buys, raises, and appeals wallet-direct in every scenario
    // here — no burner proxy needed on the buyer side.

    cc = courtCostWeiFor(priceCents);
    dt = deterrenceWeiFor(priceCents);
    stake = cc + dt;
    costWei = priceCents * WEI_PER_CENT;
  });

  // The mirror's role → address map. In the mock every role is a distinct
  // signer (unlike live where deployer == seller == admin juror), so
  // `expectedByAddress` aggregates 1:1.
  function addressOf(): Record<Role, string> {
    return {
      buyer: signers.bob.address,
      seller: signers.alice.address,
      admin: signers.deployer.address, // == court.admin() == the admin juror wallet
      ai1: signers.ai1.address,
      ai2: signers.ai2.address,
    };
  }

  const ROLE_ADDRS = (): string[] => Object.values(addressOf());

  async function snapshotPending(addrs: string[]): Promise<Map<string, bigint>> {
    const snap = new Map<string, bigint>();
    for (const a of addrs) snap.set(a.toLowerCase(), await contract.getPendingBalance(a));
    return snap;
  }

  /// Create a fully-staked ONE-copy floor-0 throwaway listing (exactly the
  /// harness's disposable dispute listing shape), returning the mirror inputs
  /// read straight off the on-chain listing struct.
  async function createThrowaway(
    title: string,
    clearKey: bigint,
  ): Promise<{ C: bigint; D: bigint; stake: bigint }> {
    // Re-seed the mock feed fresh: earlier scenarios in the same suite may have
    // time-travelled past MAX_PRICE_STALENESS.
    await priceFeed.updateAnswer(ETH_PRICE_IN_USD_8_DECIMALS);
    const enc = await encryptKey(contractAddress, aliceProxyAddr, clearKey);
    const args: CreateListingArgs = [
      ethers.encodeBytes32String(title),
      priceCents,
      NumCopiesCategory.One,
      ReleaseStrategy.SoftFinality,
      1n,
      enc.handles[0] as unknown as string,
      enc.inputProof as unknown as string,
      TEST_IV,
      TEST_MANIFEST_ID,
      "ipfs://dummy",
    ];
    await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, { value: stake });
    const listing = await contract.getListing(0n);
    return {
      C: BigInt(listing.snapshotCourtCostWei),
      D: BigInt(listing.snapshotDeterrenceWei),
      stake: BigInt(listing.stakedWei),
    };
  }

  /// Floor-0 buy (`minCoverageWei = 0` → `reservedCoverageWei = 0`,
  /// `freeBaseWei = stake`) followed by a dispute paying exactly `C + D`.
  /// Returns the escrow amount (A) and the dispute id.
  async function buyAndRaise(): Promise<{ escrowId: bigint; disputeId: bigint; A: bigint }> {
    await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
    const escrow = await contract.getEscrow(0n);
    expect(escrow.reservedCoverageWei).to.eq(0n); // floor-0 buy reserves nothing
    await contract
      .connect(signers.bob)
      .raiseDispute(0n, CourtTier.Small, "ar://evidence", { value: cc + dt });
    // One listing per test → escrowId 0, disputeId 0.
    return { escrowId: 0n, disputeId: 0n, A: BigInt(escrow.amount) };
  }

  /// Cast a full 3-juror round (all-voted trigger marks the round decryptable,
  /// no vote-window time-travel) and finalize.
  async function ruleAllVoted(disputeId: bigint, ballot: 1 | 2) {
    const v = BigInt(ballot);
    await ruleViaCourt(
      courtContract,
      courtAddress,
      voters,
      disputeId,
      { admin: v, ai1: v, ai2: v },
      signers.deployer,
      { allVoted: true },
    );
  }

  /// Buyer files a MAJORITY appeal wallet-direct (`msg.value == appealCost`).
  async function buyerAppealMajority(escrowId: bigint, disputeId: bigint) {
    const cost = await courtContract.appealCost(disputeId, "0x");
    await contract.connect(signers.bob).appeal(escrowId, CourtTier.Small, { value: cost });
  }

  /// Publisher files a MAJORITY appeal through their burner proxy (the
  /// `_resolveWallet` path — an EOA publisher reverts).
  async function publisherAppealMajority(escrowId: bigint, disputeId: bigint) {
    const cost = await courtContract.appealCost(disputeId, "0x");
    const data = contract.interface.encodeFunctionData("appeal", [escrowId, CourtTier.Small]);
    await aliceProxy
      .connect(signers.aliceBurner)
      .executeBatch([{ to: contractAddress, value: cost, data }], { value: cost });
  }

  /// Read one named arg off the first matching event emitted from the gate.
  function slashedFromEvent(receipt: ContractTransactionReceipt, eventName: string): bigint {
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== contractAddress.toLowerCase()) continue;
      try {
        const parsed = contract.interface.parseLog({
          topics: [...log.topics],
          data: log.data,
        });
        if (parsed?.name === eventName) return parsed.args.slashedWei as bigint;
      } catch {
        // not one of the gate's events — keep scanning
      }
    }
    throw new Error(`${eventName} event not found in receipt`);
  }

  /// The single assertion engine shared by every scenario: measure the actual
  /// per-address `getPendingBalance` deltas across the whole flow, compute the
  /// mirror's prediction from the on-chain constants, and assert they match to
  /// the wei. Also drains the OG fee store to cross-check the mirror's
  /// (un-getter-able) `feeStore` term via conservation.
  async function assertMirror(
    before: Map<string, bigint>,
    args: {
      A: bigint;
      C: bigint;
      D: bigint;
      stake: bigint;
      appeals: AppealAction[];
      terminal: Terminal;
      finalRuling: 0 | 1 | 2;
      finalMajority: VoterName[];
    },
    ctxBalBefore: bigint,
    feeStoreBefore: bigint,
  ): Promise<ExpectedCredits> {
    const expected = computeExpected({
      A: args.A,
      C: args.C,
      D: args.D,
      stake: args.stake,
      soldOut: true, // one-copy listing sells out at buy
      reservedCoverageWei: 0n, // floor-0 buy
      freeBaseWei: args.stake, // sole escrow → whole base free
      appeals: args.appeals,
      terminal: args.terminal,
      finalRuling: args.finalRuling,
      finalMajority: args.finalMajority,
    });
    const byAddr = expectedByAddress(expected, addressOf());

    // Every role's ACTUAL pending delta === the mirror's prediction.
    for (const addr of ROLE_ADDRS()) {
      const key = addr.toLowerCase();
      const pre = before.get(key)!;
      const post = await contract.getPendingBalance(addr);
      const want = byAddr.get(key) ?? 0n;
      expect(post - pre, `pending delta for ${key}`).to.eq(want);
    }

    // Conservation cross-check of the mirror's feeStore term. Drain the OG fee
    // store (only the OG can, and it zeroes `feeStoreBalanceWei`); the drained
    // amount is exactly the scenario's feeStore delta since it was snapshotted
    // right before the flow. All ETH that entered the gate over the scenario
    // (stake at create + costWei at buy + cc+dt dispute fee + any appeal stakes)
    // must resolve into: pending deltas + feeStore delta + surviving stakedWei.
    let feeStoreDelta = 0n;
    if (expected.feeStore > 0n) {
      const ogBalBefore = await ethers.provider.getBalance(signers.deployer.address);
      const tx = await contract.connect(signers.deployer).ogWithdraw();
      const rcpt = await tx.wait();
      const gas = rcpt!.gasUsed * rcpt!.gasPrice;
      const ogBalAfter = await ethers.provider.getBalance(signers.deployer.address);
      feeStoreDelta = ogBalAfter - ogBalBefore + gas - feeStoreBefore;
    }
    expect(feeStoreDelta, "feeStore delta vs mirror").to.eq(expected.feeStore);

    // Global conservation: every wei is accounted for. Compare the gate's ETH
    // balance delta over the scenario against the sum of all pending deltas,
    // the drained feeStore, and the change in the listing's surviving stake.
    let pendingDeltaSum = 0n;
    for (const addr of ROLE_ADDRS()) {
      pendingDeltaSum += (await contract.getPendingBalance(addr)) - before.get(addr.toLowerCase())!;
    }
    const stakedAfter = BigInt((await contract.getListing(0n)).stakedWei);
    const ctxBalAfter = await ethers.provider.getBalance(contractAddress);
    // ctxBalAfter already reflects the ogWithdraw drain; add feeStoreDelta back.
    expect(ctxBalAfter - ctxBalBefore + feeStoreDelta, "gate ETH balance conservation").to.eq(
      pendingDeltaSum + expected.feeStore + (stakedAfter - args.stake),
    );

    return expected;
  }

  it("S3-shape: R0 {1,1,1} seller-win, no appeal → finalizeIfAppealWindowClosed", async () => {
    const { C, D, stake: st } = await createThrowaway("SM-S3", 0xa3n);
    const before = await snapshotPending(ROLE_ADDRS());
    const ctxBalBefore = await ethers.provider.getBalance(contractAddress);
    const { escrowId, disputeId, A } = await buyAndRaise();

    await ruleAllVoted(disputeId, 1); // seller wins, all three in majority
    expect(await courtContract.currentRuling(disputeId)).to.eq(1n);

    // Round 0 is non-terminal → full appeal window; cross it before finalizing.
    await time.increase(TEST_WINDOWS.appealWindow + 10);
    const receipt = await (await contract.finalizeIfAppealWindowClosed(escrowId)).wait();
    expect((await contract.getEscrow(escrowId)).status).to.eq(
      EscrowStatus.DisputeEndedPublisherWon,
    );

    const expected = await assertMirror(
      before,
      {
        A,
        C,
        D,
        stake: st,
        appeals: [],
        terminal: "finalize-majority",
        finalRuling: 1,
        finalMajority: ["admin", "ai1", "ai2"],
      },
      ctxBalBefore,
      0n,
    );
    // Seller win → BuyerFeeSlashed(slashedWei); cross-check the mirror's value.
    expect(slashedFromEvent(receipt!, "BuyerFeeSlashed")).to.eq(expected.slashedWei);
  });

  it("S4-shape: R0 {2,2,1} buyer-win + publisher slash → finalizeIfAppealWindowClosed", async () => {
    const { C, D, stake: st } = await createThrowaway("SM-S4", 0xa4n);
    const before = await snapshotPending(ROLE_ADDRS());
    const ctxBalBefore = await ethers.provider.getBalance(contractAddress);
    const { escrowId, disputeId, A } = await buyAndRaise();

    // 2 buyer + 1 seller → buyer wins; admin & ai1 are the final majority.
    await ruleViaCourt(
      courtContract,
      courtAddress,
      voters,
      disputeId,
      { admin: 2n, ai1: 2n, ai2: 1n },
      signers.deployer,
      { allVoted: true },
    );
    expect(await courtContract.currentRuling(disputeId)).to.eq(2n);

    await time.increase(TEST_WINDOWS.appealWindow + 10);
    const receipt = await (await contract.finalizeIfAppealWindowClosed(escrowId)).wait();
    expect((await contract.getEscrow(escrowId)).status).to.eq(EscrowStatus.DisputeEndedBuyerWon);

    const expected = await assertMirror(
      before,
      {
        A,
        C,
        D,
        stake: st,
        appeals: [],
        terminal: "finalize-majority",
        finalRuling: 2,
        finalMajority: ["admin", "ai1"],
      },
      ctxBalBefore,
      0n,
    );
    // Buyer win → StakeSlashed(slashedWei); cross-check the mirror's value.
    expect(slashedFromEvent(receipt!, "StakeSlashed")).to.eq(expected.slashedWei);
  });

  it("S6-shape: R0 {admin:1} only → no majority → triggerDefaultFinalization", async () => {
    const { C, D, stake: st } = await createThrowaway("SM-S6", 0xa6n);
    const before = await snapshotPending(ROLE_ADDRS());
    const ctxBalBefore = await ethers.provider.getBalance(contractAddress);
    const { escrowId, disputeId, A } = await buyAndRaise();

    // A single ballot never reaches a majority (needs ≥2 same). Fewer than
    // three voted → the vote window must close, then requestFinalize.
    await ruleViaCourt(
      courtContract,
      courtAddress,
      voters,
      disputeId,
      { admin: 1n },
      signers.deployer,
    );
    expect(await courtContract.currentRuling(disputeId)).to.eq(0n);

    // Round-0 no-majority abandonment → dispute (retrial) window lapses →
    // triggerDefaultFinalization.
    const escrow = await contract.getEscrow(escrowId);
    expect(escrow.status).to.eq(EscrowStatus.AwaitingRetrial);
    await time.increase(TEST_WINDOWS.disputeWindow + 10);
    await (await contract.triggerDefaultFinalization(escrowId)).wait();
    expect((await contract.getEscrow(escrowId)).status).to.eq(
      EscrowStatus.DisputeEndedPublisherWon,
    );

    await assertMirror(
      before,
      {
        A,
        C,
        D,
        stake: st,
        appeals: [],
        terminal: "default",
        finalRuling: 0,
        finalMajority: [],
      },
      ctxBalBefore,
      0n,
    );
  });

  it("S9-shape: buyer + publisher majority appeals, seller wins final → finalizeIfAppealWindowClosed", async () => {
    const { C, D, stake: st } = await createThrowaway("SM-S9", 0xa9n);
    const before = await snapshotPending(ROLE_ADDRS());
    const ctxBalBefore = await ethers.provider.getBalance(contractAddress);
    const { escrowId, disputeId, A } = await buyAndRaise();
    const appeals: AppealAction[] = [];

    // R0: seller wins → buyer is loser, files a majority appeal (2C) → round 1.
    await ruleAllVoted(disputeId, 1);
    await buyerAppealMajority(escrowId, disputeId);
    appeals.push({ appellant: "buyer", opensRound: 1 });

    // R1: buyer wins → publisher is loser, files a majority appeal (4C) → round 2.
    await ruleAllVoted(disputeId, 2);
    await publisherAppealMajority(escrowId, disputeId);
    appeals.push({ appellant: "publisher", opensRound: 2 });

    // R2 (terminal): seller wins final. Terminal round → 0-length appeal
    // window → finalizable immediately (no time-travel).
    await ruleAllVoted(disputeId, 1);
    expect(await courtContract.currentRuling(disputeId)).to.eq(1n);
    const receipt = await (await contract.finalizeIfAppealWindowClosed(escrowId)).wait();
    expect((await contract.getEscrow(escrowId)).status).to.eq(
      EscrowStatus.DisputeEndedPublisherWon,
    );
    expect(await contract.wasFallback(escrowId)).to.eq(false);

    const expected = await assertMirror(
      before,
      {
        A,
        C,
        D,
        stake: st,
        appeals,
        terminal: "finalize-majority",
        finalRuling: 1,
        finalMajority: ["admin", "ai1", "ai2"],
      },
      ctxBalBefore,
      0n,
    );
    expect(slashedFromEvent(receipt!, "BuyerFeeSlashed")).to.eq(expected.slashedWei);
  });

  it("S11-shape: buyer + publisher majority appeals, R2 zero votes → executeAppealFallback", async () => {
    const { C, D, stake: st } = await createThrowaway("SM-S11", 0xa11n);
    const before = await snapshotPending(ROLE_ADDRS());
    const ctxBalBefore = await ethers.provider.getBalance(contractAddress);
    const { escrowId, disputeId, A } = await buyAndRaise();
    const appeals: AppealAction[] = [];

    // R0: seller wins → buyer majority appeal (2C) → round 1.
    await ruleAllVoted(disputeId, 1);
    await buyerAppealMajority(escrowId, disputeId);
    appeals.push({ appellant: "buyer", opensRound: 1 });

    // R1: buyer wins → publisher majority appeal (4C) → round 2.
    await ruleAllVoted(disputeId, 2);
    await publisherAppealMajority(escrowId, disputeId);
    appeals.push({ appellant: "publisher", opensRound: 2 });

    // R2 (terminal): ZERO votes → no majority. Fewer than three voted → the
    // vote window closes (time-travel), then requestFinalize → finalize with a
    // no-majority ruling. Terminal round → executeAppealFallback runs
    // immediately (0-length appeal window).
    await ruleViaCourt(courtContract, courtAddress, voters, disputeId, {}, signers.deployer);
    expect(await courtContract.currentRuling(disputeId)).to.eq(0n);
    expect((await contract.getEscrow(escrowId)).status).to.eq(EscrowStatus.AwaitingRetrial);

    await (await contract.executeAppealFallback(escrowId)).wait();
    expect(await contract.wasFallback(escrowId)).to.eq(true);

    await assertMirror(
      before,
      {
        A,
        C,
        D,
        stake: st,
        appeals,
        terminal: "fallback",
        finalRuling: 0,
        finalMajority: [],
      },
      ctxBalBefore,
      0n,
    );
  });
});
