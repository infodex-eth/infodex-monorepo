import {
  BurnerProxy,
  BurnerProxyFactory,
  BurnerRegistry,
  FHEListingsGate,
  JurorCourt,
  JurorCourt__factory,
  MockV3Aggregator,
} from "../types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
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
  wireBurnerProxyFactory,
  wireArbitrable,
  wireBurnerRegistry,
} from "./helpers";

// ───────────────────────────────────────────────────────────────────────────
// M22.1 — Global solvency-invariant harness (SECURITY_REMEDIATION_SPEC.md §4
// baseline row). A multi-op conservation check asserted after EVERY transition
// across one continuous, interleaved concurrent-dispute-WITH-appeals timeline.
// This is the structural backstop the H2→M-COVER→M-REP chain (M22.2a–M22.4)
// each EXTENDS in-milestone — never replaces. Built on the post-M22.0 base
// (L5's juror-dust sweep makes the books exactly tight; see
// milestone-feedback/M22.0.md §"For M22.1").
//
// Modelled on JurorCourtSR5.ts's single-scenario "Contract ETH balance =="
// assert and its `ogWithdraw` feeStore round-trip — but unlike the seed (whose
// asserts are end-of-test, drain-based, `beforeEach`-redeployed) this harness
// deploys ONCE and asserts against a running test-side mirror after every step.
//
//   THE EQUATION (asserted to the wei after every transition):
//
//   contractBalance == Σ pending
//                    + feeStore                       (test-side mirror; private on-chain)
//                    + Σ listing.stakedWei
//                    + Σ buyerCourtStakeWei            (spec §4 trap #1 — NOT omitted)
//                    + Σ publisherAppealHeldWei        (M22.2a/H2 — via extraTerms)
//                    + Σ in-flight escrow.amount       (held buyListing → settle)
//                    + Σ in-flight buyer deterrence    (held raiseDispute → settle)
//
// The first five summands are spec §4's evolving BUCKET equation (the buckets
// H2/H3/M6/M7 corrupt). M22.2a (H2) added the fifth: `Σ publisherAppealHeldWei`,
// the per-escrow bucket the de-share moves the publisher appeal-held ETH into —
// it enters via the `extraTerms` seam (one line in `step`). Per spec §4 trap #2
// this REBALANCES the equation (ETH left `stakedWei` for the new bucket); net
// invariant value is unchanged. The last two are the buyer's always-held ETH
// that is in NONE of the buckets between a buy/raise and terminal settlement —
// so the literal bucket equation only balances at rest (which is exactly why the
// seed test asserts post-settlement only). An after-EVERY-transition invariant
// with open disputed escrows at assert time MUST account for them to be a true
// conservation check (per §4's custodial-terms clause + trap, completed M22.1 —
// the finish of trap #1's own logic). They are constant held-ETH, not evolving
// buckets, so they stay in `assertSolvent` directly rather than `extraTerms`.
//
//   SPEC §4 TRAPS (encoded inline below):
//   1. Σ buyerCourtStakeWei over open escrows is REQUIRED from day one — the seed
//      omits it only because its no-appeal scenario has no live court stake at
//      assert time. Non-zero at ≥1 assert here.
//   2. H2 rebalances TERMS, not VALUE: M22.2a (done) moves the publisher appeal-
//      held portion out of `stakedWei` into `publisherAppealHeldWei`; `stakedWei`
//      shrinks by the same amount. Net invariant value unchanged. Added here via
//      `extraTerms` + asserted directly in the peak/finalize/fallback shapes.
//   3. reservedCoverageWei / reservedStakeWei are NOT balance summands — they
//      PARTITION existing staked ETH. M22.3 adds `stakedWei ≥ reservedStakeWei`
//      as a CONSISTENCY check, never a summand (that would double-count).
//   4. publisherLockedStakeWei is NOT a balance summand — it is a derived O(1)
//      aggregate. M22.4 adds `publisherLockedStakeWei[p] == Σ stakedWei` as a
//      CONSISTENCY check (catches a missed mutation site).
//   5. (TS-side id enumeration) the gate exposes NO `listings.length` /
//      `nextEscrowId` getter — the harness must REMEMBER every listingIdx /
//      escrowId it creates (`ledger.listingIds` / `ledger.escrowIds`).
// ───────────────────────────────────────────────────────────────────────────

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
  Medium = 1,
  Large = 2,
}
enum EscrowStatus {
  AwaitingBuyerDecision = 0,
  Reviewed = 1,
  ChallengePeriodEnded = 2,
  InDispute = 3,
  AwaitingRetrial = 4,
  DisputeEndedBuyerWon = 5,
  DisputeEndedPublisherWon = 6,
  AwaitingFinalization = 7,
}
enum ListingStatus {
  Active = 0,
  Sold = 1,
  Delisted = 2,
}

// Statuses where the buyer's purchase (`escrow.amount`) is STILL held by the
// contract (not yet routed to a winner's `pendingWithdrawals`). The struct's
// `amount` field is NOT zeroed at settlement, so the status gate — not the field
// value — decides inclusion.
const AMOUNT_HELD = new Set<number>([
  EscrowStatus.AwaitingBuyerDecision,
  EscrowStatus.InDispute,
  EscrowStatus.AwaitingRetrial,
  EscrowStatus.AwaitingFinalization,
]);
// Statuses where the buyer's deterrence portion of `buyerDisputeFee` is still
// held (paid at raiseDispute, distributed at terminal settlement). The court-cost
// portion lives in `buyerCourtStakeWei`; only the deterrence is otherwise loose.
const DETERRENCE_HELD = new Set<number>([
  EscrowStatus.InDispute,
  EscrowStatus.AwaitingRetrial,
  EscrowStatus.AwaitingFinalization,
]);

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
  deployer: HardhatEthersSigner; // admin / arbitrator / OG / juror "admin"
  alice: HardhatEthersSigner; // publisher (proxied — create + publisher appeal)
  bob: HardhatEthersSigner; // buyer of E0 (publisher-appeal escrow)
  carol: HardhatEthersSigner; // 2nd buyer of E1 (tie-appeal → fallback, proxied)
  dave: HardhatEthersSigner; // raw-EOA buyer of E2 (buyer-wins, no appeal)
  erin: HardhatEthersSigner; // raw-EOA buyer of E3 (round-0 abandon)
  frank: HardhatEthersSigner; // raw-EOA buyer of E4 (buyer-wins + publisher appeal, L2)
  grace: HardhatEthersSigner; // raw-EOA buyer of E5 (buyer-wins + publisher appeal, L2)
  ai1: HardhatEthersSigner;
  ai2: HardhatEthersSigner;
  aliceBurner: HardhatEthersSigner;
  carolBurner: HardhatEthersSigner;
  // M16.0: burner EOAs routing the three v1 jurors' encrypted ballots.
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
  // M26.1 (Finding 2): reverse wiring — the court gates createDispute to this
  // gate (OnlyArbitrable), so raiseDispute reverts without it.
  await wireArbitrable(deployer, contract, courtContract);

  return {
    contract,
    address: await contract.getAddress(),
    courtContract,
    courtAddress: await courtContract.getAddress(),
    priceFeed,
  };
}

async function encryptKey(contractAddress: string, signerAddress: string, clearKey: bigint) {
  return fhevm.createEncryptedInput(contractAddress, signerAddress).add128(clearKey).encrypt();
}

/// Route an `appeal(escrowId, tier)` call through a buyer/publisher's burner
/// proxy. SR5 `appeal` calls `_resolveWallet()` to derive the appellant.
async function appealViaProxy(
  gate: FHEListingsGate,
  gateAddr: string,
  proxy: BurnerProxy,
  burner: HardhatEthersSigner,
  escrowId: bigint | number,
  tier: number,
  valueWei: bigint,
) {
  const data = gate.interface.encodeFunctionData("appeal", [escrowId, tier]);
  return proxy.connect(burner).executeBatch([{ to: gateAddr, value: valueWei, data }], {
    value: valueWei,
  });
}

/// The running test-side ledger. `feeStore` mirrors the private
/// `feeStoreBalanceWei`; `listingIds` / `escrowIds` are the spec §4 trap #5
/// id-enumeration (no on-chain length getter); `participants` is the deduped
/// pending-recipient set (admin == deployer == juror1 is one entry).
type Ledger = {
  feeStore: bigint;
  listingIds: number[];
  escrowIds: bigint[];
  participants: Set<string>;
};

describe("M22.1 — global solvency invariant (baseline)", () => {
  let signers: Signers;
  let contract: FHEListingsGate;
  let contractAddress: string;
  let courtContract: JurorCourt;
  let courtAddress: string;

  let registry: BurnerRegistry;
  let factory: BurnerProxyFactory;
  let aliceProxy: BurnerProxy;
  let aliceProxyAddr: string;
  let carolProxy: BurnerProxy;
  let voters: CourtVoters;
  // M25.0: the mock ETH/USD feed. This harness deploys ONCE and time-travels
  // ~7 days across its later buys/creates, so the feed is re-seeded fresh (same
  // $2000 → no wei-math change) inside `buy` / `createInfiniteListing` before
  // each live price read, keeping it within `MAX_PRICE_STALENESS`.
  let priceFeed: MockV3Aggregator;

  let priceCents: bigint;
  let cc: bigint;
  let dt: bigint;
  let stake: bigint;
  let costWei: bigint;

  const ledger: Ledger = {
    feeStore: 0n,
    listingIds: [],
    escrowIds: [],
    participants: new Set<string>(),
  };

  // ── deploy ONCE; never reset (no beforeEach) ──────────────────────────────
  before(async () => {
    const s = await ethers.getSigners();
    signers = {
      deployer: s[0],
      alice: s[1],
      bob: s[2],
      ai1: s[3],
      ai2: s[4],
      carol: s[5],
      carolBurner: s[6],
      dave: s[7],
      erin: s[8],
      frank: s[9],
      grace: s[10],
      aliceBurner: s[15],
      adminBurner: s[17],
      ai1Burner: s[18],
      ai2Burner: s[19],
    };

    ({
      contract,
      address: contractAddress,
      courtContract,
      courtAddress,
      priceFeed,
    } = await deployGate(signers.deployer));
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
    // alice's proxy routes createListing + the publisher appeal; carol's routes
    // the tie-appeals. bob/dave/erin never appeal, so they buy/raise as raw EOAs.
    ({ proxy: aliceProxy, proxyAddr: aliceProxyAddr } = await setupBurnerProxy(
      registry,
      factory,
      signers.alice,
      signers.aliceBurner,
    ));
    ({ proxy: carolProxy } = await setupBurnerProxy(
      registry,
      factory,
      signers.carol,
      signers.carolBurner,
    ));

    priceCents = 100_00n;
    cc = courtCostWeiFor(priceCents);
    dt = deterrenceWeiFor(priceCents);
    stake = cc + dt;
    costWei = priceCents * WEI_PER_CENT;

    // Deduped participant set — every wallet that can hold pendingWithdrawals.
    // admin == deployer == juror1 collapses to one Set entry by address.
    for (const a of [
      signers.deployer.address,
      signers.alice.address,
      signers.bob.address,
      signers.carol.address,
      signers.dave.address,
      signers.erin.address,
      signers.frank.address,
      signers.grace.address,
      signers.ai1.address,
      signers.ai2.address,
    ]) {
      ledger.participants.add(a);
    }
  });

  // ── the invariant ─────────────────────────────────────────────────────────
  // `extraTerms` / `consistencyChecks` are the present-but-empty extension
  // seams: M22.2a passes `[publisherAppealHeldSum]` via extraTerms (a one-line
  // change in `step`); M22.3 / M22.4 push their `stakedWei ≥ reservedStakeWei`
  // and `publisherLockedStakeWei == Σ stakedWei` closures via consistencyChecks.
  async function assertSolvent(
    ctx: Ledger,
    label: string,
    extraTerms: bigint[] = [],
    consistencyChecks: Array<() => Promise<void>> = [],
  ): Promise<void> {
    const contractBal = await ethers.provider.getBalance(contractAddress);

    // Σ pending over the DEDUPED participant set.
    let pending = 0n;
    for (const a of ctx.participants) pending += await contract.getPendingBalance(a);

    // feeStore from the TEST-SIDE MIRROR — `feeStoreBalanceWei` is private and an
    // after-every-step harness cannot drain it each time (the seed's per-step
    // `ogWithdraw` round-trip only works once, at the end).
    const feeStore = ctx.feeStore;

    // Σ listing.stakedWei over the TS-side listing-id array (trap #5).
    let staked = 0n;
    for (const lid of ctx.listingIds) staked += (await contract.listings(lid)).stakedWei;

    // Σ buyerCourtStakeWei over the TS-side escrow-id array (trap #1 — the seed
    // silently omits this; an interleaved-with-appeals harness cannot).
    let buyerCourt = 0n;
    for (const eid of ctx.escrowIds) buyerCourt += await contract.buyerCourtStakeWei(eid);

    // Always-held buyer ETH that is in NONE of the four buckets between buy/raise
    // and terminal settlement (see file header). Status-gated: terminal escrows
    // have already routed these to pending/feeStore but DON'T zero the struct
    // fields, so the field value alone would double-count.
    let inflight = 0n;
    for (const eid of ctx.escrowIds) {
      const e = await contract.getEscrow(eid);
      const st = Number(e.status);
      if (AMOUNT_HELD.has(st)) inflight += e.amount;
      if (DETERRENCE_HELD.has(st)) {
        inflight += (await contract.listings(e.itemIdx)).snapshotDeterrenceWei;
      }
    }

    const extra = extraTerms.reduce((a, b) => a + b, 0n);
    expect(
      pending + feeStore + staked + buyerCourt + inflight + extra,
      `solvency @ ${label}`,
    ).to.eq(contractBal);

    for (const chk of consistencyChecks) await chk();
  }

  /// M22.2a (H2): Σ publisherAppealHeldWei over the TS-side escrow-id set — the
  /// new per-escrow bucket the de-share moves the publisher appeal-held ETH into
  /// (mirror of the `staked` sum). Per spec §4 trap #2 this term REBALANCES the
  /// equation (the ETH left `listing.stakedWei` for the bucket); net invariant
  /// value is unchanged. Passed through the `extraTerms` seam below.
  async function publisherAppealHeldSum(): Promise<bigint> {
    let sum = 0n;
    for (const eid of ledger.escrowIds) sum += await contract.publisherAppealHeldWei(eid);
    return sum;
  }

  /// M22.3 (M-COVER): consistency closure — `reservedStakeWei[idx] ≤
  /// listing.stakedWei` for EVERY listing after EVERY transition. Per spec §4
  /// trap #3 this is a CONSISTENCY assertion, NOT a value-equation summand:
  /// reservedStakeWei partitions the base stake (the coverage reserved to live
  /// escrows), so the partition can never exceed the whole. Catches a missed
  /// reservation/release site or an over-draw past `drawableBase`. Picked up for
  /// every listing in `ledger.listingIds` automatically — incl. E2's reserved
  /// L1 (equality while live) and the floor-0 Phase 4/5 listings (0 ≤ stakedWei).
  async function assertReservationWithinStake(): Promise<void> {
    for (const lid of ledger.listingIds) {
      const staked = (await contract.listings(lid)).stakedWei;
      const reserved = await contract.reservedStakeWei(lid);
      expect(reserved <= staked, `reservedStakeWei ≤ stakedWei @ listing ${lid}`).to.eq(true);
    }
  }

  /// M22.4 (M-REP): consistency closure — `publisherLockedStakeWei[p] ==
  /// Σ_listings(p) listing.stakedWei` after EVERY transition. Per spec §4 trap
  /// #5 this is a CONSISTENCY assertion, NOT a value-equation summand: the
  /// aggregate is derived from the same `stakedWei` already counted by the
  /// `staked` term, so adding it would double-count. This is what catches a
  /// MISSED Deliverable-2 mutation site — instrument five of six and the sixth
  /// desyncs the aggregate here on the very next step. Sums per-publisher over
  /// the TS-side listing-id array (every listing in this harness is alice's, but
  /// the check groups by `listing.publisher` so it generalizes).
  async function assertLockedStakeAggregate(): Promise<void> {
    const expected = new Map<string, bigint>();
    for (const lid of ledger.listingIds) {
      const listing = await contract.listings(lid);
      expected.set(listing.publisher, (expected.get(listing.publisher) ?? 0n) + listing.stakedWei);
    }
    for (const [publisher, sum] of expected) {
      const onChain = await contract.publisherLockedStakeWei(publisher);
      expect(onChain, `publisherLockedStakeWei == Σ stakedWei @ publisher ${publisher}`).to.eq(sum);
    }
  }

  /// SR3 demote-on-slash: consistency closure — every listing's DLL node must
  /// live in the sentinel its status + stake dictate, after EVERY transition:
  ///   Active   ⇒ listId 3 ⟺ stakedWei < snapshotCourtCost + snapshotDeterrence
  ///   Sold     ⇒ listId 1
  ///   Delisted ⇒ listId 2
  /// Catches a settlement path that slashes the base below the perfect-trust
  /// threshold without re-homing the node (the `_unlockStake` demote this
  /// harness's Phase-3 fallback exercises: L0 zeroed while Active) or a
  /// re-home against the wrong status. The gate exposes no per-node getter, so
  /// membership is decoded by paging all four sentinels via `getListings` and
  /// cross-checked against the O(1) `sentinelLength` counters (a >20-listing
  /// sentinel would fail the coverage check loudly, not under-assert).
  async function assertDllHomeConsistency(): Promise<void> {
    const home = new Map<bigint, number>();
    for (let sentinel = 0; sentinel < 4; sentinel++) {
      const [, idxs] = await contract.getListings(sentinel, 20, false);
      for (const idx of idxs) home.set(idx, sentinel);
      expect(BigInt(idxs.length), `sentinel ${sentinel} fetch covers its whole list`).to.eq(
        await contract.sentinelLength(sentinel),
      );
    }
    for (const lid of ledger.listingIds) {
      const listing = await contract.listings(lid);
      const listId = home.get(BigInt(lid));
      if (Number(listing.status) === ListingStatus.Active) {
        const threshold = listing.snapshotCourtCostWei + listing.snapshotDeterrenceWei;
        const expected = listing.stakedWei < threshold ? 3 : 0;
        expect(
          listId,
          `Active listing ${lid} home (stake ${listing.stakedWei} vs threshold ${threshold})`,
        ).to.eq(expected);
      } else if (Number(listing.status) === ListingStatus.Sold) {
        expect(listId, `Sold listing ${lid} home`).to.eq(1);
      } else {
        expect(listId, `Delisted listing ${lid} home`).to.eq(2);
      }
    }
  }

  /// Run `fn` (one state transition) then assert solvency. M22.2a extends the
  /// equation by changing ONLY this wrapper (extraTerms), not every call site:
  /// `Σ publisherAppealHeldWei` enters via extraTerms. M22.3 pushes the
  /// `reservedStakeWei ≤ stakedWei` closure via the consistencyChecks seam (NOT
  /// the value equation — trap #3).
  async function step(label: string, fn: () => Promise<void>): Promise<void> {
    await fn();
    await assertSolvent(
      ledger,
      label,
      [await publisherAppealHeldSum()],
      [assertReservationWithinStake, assertLockedStakeAggregate, assertDllHomeConsistency],
    );
  }

  // ── test-side feeStore mirror ──────────────────────────────────────────────
  // Every `feeStoreBalanceWei` mutation site in contracts/ (by grep), mirrored
  // with a pure helper citing the site. The ONLY debit is `ogWithdraw` (zeroes
  // it). `executeAppealFallback` credits ZERO (platform untouched — the 50/50
  // griefing-deterrent equilibrium). Credit helpers READ pre-settlement chain
  // state and must be called INSIDE the step BEFORE the settlement tx.

  /// SELLER-WINS finalize (`_applyContingentSettlement` else-branch):
  ///   feeStore += (jurorPool − payoutPerJuror·n)   [FHEListingsGate.sol :1189 — L5 dust sweep]
  ///   feeStore += deterrenceWei                     [:1193 — full platform cut]
  /// jurorPool = the LOSER (buyer) court-stake side (:1180), which grows with
  /// every appeal top-up / contingent — so read it live, never assume `cc`.
  async function mirrorSellerWins(escrowId: bigint, majorityCount: bigint): Promise<void> {
    const jurorPool = await contract.buyerCourtStakeWei(escrowId);
    const payoutPerJuror = jurorPool / majorityCount;
    const dust = jurorPool - payoutPerJuror * majorityCount;
    const deterrenceWei = (await listingOfEscrow(escrowId)).snapshotDeterrenceWei;
    ledger.feeStore += dust + deterrenceWei;
  }

  /// BUYER-WINS finalize (`_applyContingentSettlement` if-branch):
  ///   feeStore += (jurorPool − payoutPerJuror·n)   [L5 dust sweep]
  ///   feeStore += fromStakePlatform                 [platform cut, NOT always
  ///     `dt`: it is min(stakeLeftAfterJurors, deterrence), capped by whatever
  ///     the (possibly under-staked) publisher stake covered]
  /// jurorPool = the LOSER (publisher) court-stake side (publisherCourtStakeWei).
  /// M22.2a (H2): the §3.1.5 base-slash draws only the base-backed snapshot
  /// portion `baseCourtCost = jurorPool − publisherAppealHeldWei`; the appeal-
  /// held portion is funded from the de-shared per-escrow bucket, so the platform
  /// cut mirror must clamp on baseCourtCost, not jurorPool. (No-appeal escrows
  /// have an empty bucket ⇒ baseCourtCost == jurorPool, unchanged from M22.1.)
  async function mirrorBuyerWins(escrowId: bigint, majorityCount: bigint): Promise<void> {
    const jurorPool = await contract.publisherCourtStakeWei(escrowId);
    const appealHeld = await contract.publisherAppealHeldWei(escrowId);
    const baseCourtCost = jurorPool - appealHeld;
    const escrow = await contract.getEscrow(escrowId);
    const listing = await contract.listings(escrow.itemIdx);
    const stakedWei = listing.stakedWei;
    const deterrenceWei = listing.snapshotDeterrenceWei;
    // M22.3 (M-COVER): the base slash is capped at this escrow's reserved
    // coverage + the currently-free base (`drawableBase`), NOT the whole stake —
    // mirror `_applyContingentSettlement`'s buyer-wins cap exactly. Floor-0
    // escrows (reservedCoverageWei == reservedStakeWei == 0) ⇒ drawableBase ==
    // stakedWei, so this is identical to the M22.2a prediction for them; it
    // diverges only when an escrow reserved coverage (e.g. E2's full cc+dt).
    const reservedCoverage = escrow.reservedCoverageWei;
    const reservedStake = await contract.reservedStakeWei(escrow.itemIdx);
    const drawableBase = reservedCoverage + (stakedWei - reservedStake);
    const fromStakeJurors = baseCourtCost > drawableBase ? drawableBase : baseCourtCost;
    const drawableLeftAfterJurors = drawableBase - fromStakeJurors;
    const fromStakePlatform =
      drawableLeftAfterJurors > deterrenceWei ? deterrenceWei : drawableLeftAfterJurors;
    const payoutPerJuror = jurorPool / majorityCount;
    const dust = jurorPool - payoutPerJuror * majorityCount;
    ledger.feeStore += dust + fromStakePlatform;
  }

  /// ROUND-0 ABANDON (`triggerDefaultFinalization`):
  ///   M22.4 (M7): an abandoned no-majority verdict is court indecision, NOT a
  ///   finding of buyer fault. The buyer's deterrence refunds to
  ///   pendingWithdrawals[buyer] (so it shifts from the in-flight deterrence
  ///   custodial term into the Σ pending term — net balance unchanged) and the
  ///   platform keeps ONLY the courtCost. buyerDisputeFee == cc + dt at round 0,
  ///   so courtCost = fee − deterrence. (Was `feeStore += buyerDisputeFee`.)
  async function mirrorAbandon(escrowId: bigint): Promise<void> {
    const escrow = await contract.getEscrow(escrowId);
    const deterrence = (await contract.listings(escrow.itemIdx)).snapshotDeterrenceWei;
    const courtCost = escrow.buyerDisputeFee - deterrence;
    ledger.feeStore += courtCost;
  }

  async function listingOfEscrow(escrowId: bigint) {
    const e = await contract.getEscrow(escrowId);
    return contract.listings(e.itemIdx);
  }

  // ── transition primitives (track ids into the ledger) ──────────────────────
  async function createInfiniteListing(title: string, clearKey: bigint): Promise<number> {
    const enc = await encryptKey(contractAddress, aliceProxyAddr, clearKey);
    const args: CreateListingArgs = [
      ethers.encodeBytes32String(title),
      priceCents,
      NumCopiesCategory.Infinite,
      ReleaseStrategy.SoftFinality,
      0n,
      enc.handles[0] as unknown as string,
      enc.inputProof as unknown as string,
      TEST_IV,
      TEST_MANIFEST_ID,
      "ipfs://dummy",
    ];
    // M25.0: keep the once-deployed ETH/USD feed fresh — this harness creates
    // listings after multi-day time-travel. Same $2000 ⇒ zero wei-math change.
    await priceFeed.updateAnswer(TEST_WINDOWS.ethPriceUsd8Dec);
    await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, { value: stake });
    const idx = ledger.listingIds.length; // listings array index == creation order
    ledger.listingIds.push(idx);
    return idx;
  }

  /// M22.3 (M-COVER): `minCoverageWei` defaults to 0 (floor-0 = shared coverage,
  /// the conservation-neutral default for the interleaved scenario). Pass a
  /// non-zero floor to reserve coverage and exercise the `stakedWei ≥
  /// reservedStakeWei` closure + the drawableBase slash cap non-trivially.
  async function buy(
    buyer: HardhatEthersSigner,
    listingIdx: number,
    minCoverageWei: bigint = 0n,
  ): Promise<bigint> {
    // M25.0: re-seed the feed fresh before the live buy-price read (same $2000),
    // since this harness buys after multi-day time-travel. ETH-ledger-neutral.
    await priceFeed.updateAnswer(TEST_WINDOWS.ethPriceUsd8Dec);
    await contract.connect(buyer).buyListing(listingIdx, minCoverageWei, { value: costWei });
    const eid = BigInt(ledger.escrowIds.length); // nextEscrowId is global, sequential
    ledger.escrowIds.push(eid);
    return eid;
  }

  async function raise(buyer: HardhatEthersSigner, escrowId: bigint): Promise<void> {
    await contract
      .connect(buyer)
      .raiseDispute(escrowId, CourtTier.Small, "ar://evidence", { value: stake });
  }

  /// Drive a 3-0 majority verdict via the all-voted trigger (NO time advance) —
  /// the only way to reach a verdict without closing a vote window, which keeps
  /// concurrent escrows' windows alive across this step. `ruling` = 1 seller / 2
  /// buyer. majority.length == 3 (so finalize sweeps a real dust remainder).
  async function ruleMajorityAllVoted(disputeId: bigint, ruling: 1 | 2): Promise<void> {
    const v = BigInt(ruling);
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

  /// Drive a no-majority verdict (1 seller + 1 buyer + 1 abstention). This
  /// CANNOT be all-voted (3 votes always yield a 2-1 majority), so it advances
  /// time past the vote deadline — sequenced so no other escrow needs its
  /// current vote window during the +24h.
  async function ruleNoMajority(disputeId: bigint): Promise<void> {
    await ruleViaCourt(
      courtContract,
      courtAddress,
      voters,
      disputeId,
      { admin: 1n, ai1: 2n },
      signers.deployer,
    );
  }

  async function disputeIdOf(escrowId: bigint): Promise<bigint> {
    return (await contract.escrowDispute(escrowId)) - 1n; // stored as disputeId + 1
  }

  // ───────────────────────────────────────────────────────────────────────────
  it("conserves ETH across interleaved concurrent disputes with appeals live", async () => {
    // ── genesis: every term zero, contract holds nothing ────────────────────
    await assertSolvent(ledger, "genesis (all zero)");

    // L0 hosts the two concurrent-with-appeals escrows (E0 publisher-appeal, E1
    // tie-appeal) plus E3 (round-0 abandon). All three are Infinite-copy, so
    // `_unlockStake`'s sold-out refund never fires and `listing.stakedWei` is the
    // shared base across them — exactly the H2 surface this harness guards.
    let L0!: number;
    await step("create L0 (Infinite)", async () => {
      L0 = await createInfiniteListing("M221-L0", 0xa0n);
    });

    // ── Phase 1 — E3: round-0 abandon (resolved first, in isolation, because
    // its no-majority round and E1's both need the *first* vote window; doing it
    // here keeps E1's later rounds collision-free) ──────────────────────────
    let E3!: bigint;
    await step("E3: erin buys L0", async () => {
      E3 = await buy(signers.erin, L0);
    });
    await step("E3: erin raises dispute", async () => {
      await raise(signers.erin, E3);
    });
    // First non-zero Σ buyerCourtStakeWei (trap #1): buyerCourtStakeWei[E3] = cc.
    await step("E3: round-0 no-majority verdict (+24h)", async () => {
      await ruleNoMajority(await disputeIdOf(E3));
    });
    await step(
      "E3: abandon → triggerDefaultFinalization (courtCost → platform, deterrence → buyer)",
      async () => {
        await time.increase(TEST_WINDOWS.appealWindow + 10); // close the retrial window
        await mirrorAbandon(E3); // M22.4 (M7): feeStore += courtCost (cc); deterrence (dt) → erin pending
        await contract.triggerDefaultFinalization(E3);
      },
    );

    // ── Phase 2 — E0 (publisher appeal) + E1 (tie-appeal): build to the PEAK
    // concurrency assert. E0's verdicts use the all-voted trigger (no time
    // advance), so E1's R0 window survives until ruleNoMajority closes it. ──
    let E0!: bigint;
    let E1!: bigint;
    await step("E0: bob buys L0", async () => {
      E0 = await buy(signers.bob, L0);
    });
    await step("E1: carol buys L0", async () => {
      E1 = await buy(signers.carol, L0);
    });
    await step("E0: bob raises dispute", async () => {
      await raise(signers.bob, E0);
    });
    await step("E1: carol raises dispute", async () => {
      await raise(signers.carol, E1);
    });

    await step("E0: round-0 BUYER-WINS verdict (3-0, no advance)", async () => {
      await ruleMajorityAllVoted(await disputeIdOf(E0), 2); // → AwaitingFinalization
    });
    // Publisher (= loser on buyer-win) appeals: own-top-up cc → the de-shared
    // publisherAppealHeldWei[E0] bucket (M22.2a/H2 — was listing.stakedWei),
    // contingent cc → buyerCourtStakeWei[E0]. The publisher appeal own-top-up
    // now sits in its per-escrow bucket + the buyer contingent in
    // buyerCourtStakeWei — both live from here through E0's finalize.
    await step("E0: alice (publisher) appeals at 2C", async () => {
      await appealViaProxy(
        contract,
        contractAddress,
        aliceProxy,
        signers.aliceBurner,
        E0,
        CourtTier.Small,
        2n * cc,
      );
    });
    await step("E0: round-1 SELLER-WINS verdict (3-0, no advance)", async () => {
      await ruleMajorityAllVoted(await disputeIdOf(E0), 1); // → AwaitingFinalization R1
    });

    // E1 to "tie-appeal mid-flight": round-0 no-majority (+24h closes E0's now-
    // settled R1 appeal window — fine, E0 finalizes later) then carol tie-appeals.
    await step("E1: round-0 no-majority verdict (+24h)", async () => {
      await ruleNoMajority(await disputeIdOf(E1)); // → AwaitingRetrial
    });
    await step("E1: carol tie-appeals (round-1, free)", async () => {
      await appealViaProxy(
        contract,
        contractAddress,
        carolProxy,
        signers.carolBurner,
        E1,
        CourtTier.Small,
        0n,
      );
    });

    // ── PEAK CONCURRENCY ASSERT (already run by the step above): E0 in
    // AwaitingFinalization R1 with its publisher appeal contributions live in
    // both buckets, AND E1 in InDispute R1 with a tie-appeal in flight — two
    // concurrent disputed escrows on one listing, appeals live. Sanity-check the
    // shape that makes this the H2-relevant state. ──────────────────────────
    expect((await contract.getEscrow(E0)).status).to.eq(EscrowStatus.AwaitingFinalization);
    expect((await contract.getEscrow(E1)).status).to.eq(EscrowStatus.InDispute);
    expect(await contract.buyerCourtStakeWei(E0)).to.eq(2n * cc); // cc base + alice contingent
    // H2: base deterrence stake ONLY (cc+dt); alice's own-top-up (cc) is now
    // de-shared into publisherAppealHeldWei[E0] (was `2C + D` co-mingled here).
    expect((await contract.listings(L0)).stakedWei).to.eq(cc + dt); // base only
    expect(await contract.publisherAppealHeldWei(E0)).to.eq(cc); // alice's own-top-up
    let liveBuyerCourt = 0n;
    for (const eid of ledger.escrowIds) liveBuyerCourt += await contract.buyerCourtStakeWei(eid);
    expect(liveBuyerCourt).to.eq(3n * cc); // E0 2C + E1 1C (E3 zeroed) — trap #1 non-zero

    // ── Phase 3 — E2 (buyer-wins, on its own listing so its base-consuming
    // slash can't desync L0's shared base) + drive E1 to fallback + finalize
    // E0/E2. E0 finalizes BEFORE E1's fallback zeroes L0.stakedWei. ──────────
    let L1!: number;
    let E2!: bigint;
    await step("create L1 (Infinite) for the buyer-wins escrow", async () => {
      L1 = await createInfiniteListing("M221-L1", 0xb1n);
    });
    await step("E2: dave buys L1 (RESERVES full coverage cc+dt)", async () => {
      // M22.3 (M-COVER): E2 opts OUT of shared coverage and reserves the full
      // slash-worth (cc+dt) on its own single-escrow listing L1. This makes
      // reservedStakeWei[L1] == stakedWei == cc+dt while E2 is live — exercising
      // the `stakedWei ≥ reservedStakeWei` closure (equality) and the drawableBase
      // slash cap with a non-zero reservation, WITHOUT changing any value flow:
      // drawableBase = reservedCoverage(cc+dt) + freeBase(0) = cc+dt = the whole
      // base, so E2's buyer-wins slash is identical to the floor-0 case.
      E2 = await buy(signers.dave, L1, cc + dt);
    });
    // M-COVER: E2's reservation is live and equals the whole base — the closure
    // now asserts equality (not the vacuous 0 ≤ stake) for L1 every step below.
    expect(await contract.reservedStakeWei(L1)).to.eq(cc + dt);
    expect((await contract.getEscrow(E2)).reservedCoverageWei).to.eq(cc + dt);
    await step("E2: dave raises dispute", async () => {
      await raise(signers.dave, E2);
    });
    await step("E2: round-0 BUYER-WINS verdict (3-0, no advance)", async () => {
      await ruleMajorityAllVoted(await disputeIdOf(E2), 2); // → AwaitingFinalization
    });

    // Finalize E0 (seller-wins) FIRST: H2 drains alice's own-top-up (cc) from the
    // E0 bucket (publisherAppealHeldWei), NOT L0.stakedWei — so the shared base
    // (cc+dt) is untouched all along (pre-H2 it was inflated to 2C+D then
    // deducted back). Its appeal window closed back at E1's round-0 +24h.
    await step("E0: finalize SELLER-WINS (dust + deterrence → platform)", async () => {
      await mirrorSellerWins(E0, 3n); // jurorPool = buyerCourtStakeWei[E0] = 2C
      await contract.finalizeIfAppealWindowClosed(E0);
    });
    expect((await contract.listings(L0)).stakedWei).to.eq(cc + dt); // base untouched on seller-win
    expect(await contract.publisherAppealHeldWei(E0)).to.eq(0n); // alice's own-top-up refunded from bucket

    // Drive E1 through round-1 + round-2 no-majority to the 2-round fallback
    // trigger. E1's R1 window is still open (no advance since carol's tie-appeal).
    await step("E1: round-1 no-majority verdict (+24h)", async () => {
      await ruleNoMajority(await disputeIdOf(E1));
    });
    await step("E1: carol tie-appeals (round-2, free)", async () => {
      await appealViaProxy(
        contract,
        contractAddress,
        carolProxy,
        signers.carolBurner,
        E1,
        CourtTier.Small,
        0n,
      );
    });
    await step("E1: round-2 no-majority verdict (+24h)", async () => {
      await ruleNoMajority(await disputeIdOf(E1)); // appealRound now 2
    });
    // ZERO-CREDIT path: executeAppealFallback splits the price 50/50, refunds all
    // court stakes (incl. the L0 base → alice) and the buyer's deterrence, and
    // touches the platform NOT AT ALL — the mirror is asserted unchanged here.
    await step("E1: executeAppealFallback (platform untouched — mirror += 0)", async () => {
      await time.increase(TEST_WINDOWS.appealWindow + 10); // close the retrial window
      const feeStoreBefore = ledger.feeStore;
      await contract.executeAppealFallback(E1);
      expect(ledger.feeStore, "fallback credits zero to feeStore").to.eq(feeStoreBefore);
    });
    expect(await contract.wasFallback(E1)).to.eq(true);
    expect((await contract.listings(L0)).stakedWei).to.eq(0n); // base refunded to alice
    expect(await contract.publisherAppealHeldWei(E1)).to.eq(0n); // carol's tie-appeals were 0-stake → bucket empty

    // Finalize E2 (buyer-wins) with L1's base fully intact → jurors paid from the
    // base, platform gets the full deterrence (the meaningful `fromStakePlatform`
    // == dt case). Its appeal window closed at E1's round-1 +24h.
    await step("E2: finalize BUYER-WINS (dust + fromStakePlatform → platform)", async () => {
      await mirrorBuyerWins(E2, 3n); // jurorPool = publisherCourtStakeWei[E2] = cc
      await contract.finalizeIfAppealWindowClosed(E2);
    });
    expect((await contract.listings(L1)).stakedWei).to.eq(0n); // base slashed for jurors+platform
    expect(await contract.reservedStakeWei(L1)).to.eq(0n); // M-COVER: reservation released in _unlockStake

    // ── Phase 4 — the TWO-BASE-CONSUMERS H2 trigger (M22.2a). The appeal-
    // exercising sibling of FHEListingsGate.ts §6.10's appeal-FREE 2-dispute
    // path: two concurrent disputed escrows on ONE listing (L2), BOTH holding a
    // live publisher appeal contingent, that both settle buyer-wins and both draw
    // on L2's single shared base (cc+dt). The M22.1 baseline deliberately AVOIDS
    // this — E2 sat on its own listing L1, and E0 finalized BEFORE E1's fallback
    // so only one consumer touched L0's base at a time. Pre-H2 the SECOND finalize
    // REVERTS: E4 drains the shared base (incl. the co-mingled appeal own-top-ups),
    // leaving E5's `buyerCourtRefund = buyerCourtStakeWei − loserContingent −
    // (jurorPool − fromStakeJurors)` to UNDERFLOW (jurorPool counts the appeal own
    // no longer backed by base). Post-H2 each escrow's appeal ETH is in its own
    // bucket, the base-slash draws only the base-backed snapshot, and the harness
    // stays solvent at EVERY transition. Extends the scenario, never replaces it. ─
    let L2!: number;
    let E4!: bigint;
    let E5!: bigint;
    await step("create L2 (Infinite) for the two-base-consumers pair", async () => {
      L2 = await createInfiniteListing("M221-L2", 0xc2n);
    });
    await step("E4: frank buys L2", async () => {
      E4 = await buy(signers.frank, L2);
    });
    await step("E5: grace buys L2", async () => {
      E5 = await buy(signers.grace, L2);
    });
    await step("E4: frank raises dispute", async () => {
      await raise(signers.frank, E4);
    });
    await step("E5: grace raises dispute", async () => {
      await raise(signers.grace, E5);
    });
    // Both reach a round-0 buyer-win (alice = loser); alice publisher-appeals both
    // at 2C, so each escrow holds alice's own-top-up (cc) in its OWN bucket + her
    // contingent (cc) in buyerCourtStakeWei. all-voted triggers (no time advance)
    // keep both escrows' windows alive until the single close below.
    await step("E4: round-0 BUYER-WINS verdict (3-0, no advance)", async () => {
      await ruleMajorityAllVoted(await disputeIdOf(E4), 2);
    });
    await step("E4: alice (publisher) appeals at 2C", async () => {
      await appealViaProxy(
        contract,
        contractAddress,
        aliceProxy,
        signers.aliceBurner,
        E4,
        CourtTier.Small,
        2n * cc,
      );
    });
    await step("E5: round-0 BUYER-WINS verdict (3-0, no advance)", async () => {
      await ruleMajorityAllVoted(await disputeIdOf(E5), 2);
    });
    await step("E5: alice (publisher) appeals at 2C", async () => {
      await appealViaProxy(
        contract,
        contractAddress,
        aliceProxy,
        signers.aliceBurner,
        E5,
        CourtTier.Small,
        2n * cc,
      );
    });

    // PEAK (two-base-consumers): two concurrent round-1 disputes on L2, EACH with
    // a live publisher appeal own-top-up de-shared into its bucket; L2's shared
    // base is untouched (cc+dt) — the H2-relevant state the baseline never builds.
    expect((await contract.getEscrow(E4)).status).to.eq(EscrowStatus.InDispute);
    expect((await contract.getEscrow(E5)).status).to.eq(EscrowStatus.InDispute);
    expect((await contract.listings(L2)).stakedWei).to.eq(cc + dt); // base only, shared
    expect(await contract.publisherAppealHeldWei(E4)).to.eq(cc); // alice's E4 own-top-up
    expect(await contract.publisherAppealHeldWei(E5)).to.eq(cc); // alice's E5 own-top-up

    await step("E4: round-1 BUYER-WINS verdict (3-0, no advance)", async () => {
      await ruleMajorityAllVoted(await disputeIdOf(E4), 2);
    });
    await step("E5: round-1 BUYER-WINS verdict (3-0, no advance)", async () => {
      await ruleMajorityAllVoted(await disputeIdOf(E5), 2);
    });

    // Close both appeal windows, then finalize both buyer-wins against the SAME
    // base. E4 drains L2's base fully (cc → jurors + dt → platform); E5 then finds
    // it empty → fully under-staked (jurors funded from its bucket + the buyer's
    // prepaid courtCost, platform 0). Pre-H2 the E5 finalize REVERTS (buyerCourt-
    // Refund underflow); post-H2 both stay solvent at every transition.
    await step("close both L2 appeal windows", async () => {
      await time.increase(TEST_WINDOWS.appealWindow + 10);
    });
    await step("E4: finalize BUYER-WINS (drains the shared base fully)", async () => {
      await mirrorBuyerWins(E4, 3n); // jurorPool 2C = snapshot cc + alice own cc
      await contract.finalizeIfAppealWindowClosed(E4);
    });
    expect((await contract.listings(L2)).stakedWei).to.eq(0n); // base fully consumed by E4
    expect(await contract.publisherAppealHeldWei(E4)).to.eq(0n); // bucket drained into jurors
    await step("E5: finalize BUYER-WINS (base already empty — the H2 trigger)", async () => {
      await mirrorBuyerWins(E5, 3n); // base 0 → fromStakePlatform 0; bucket funds jurors
      await contract.finalizeIfAppealWindowClosed(E5);
    });
    expect((await contract.listings(L2)).stakedWei).to.eq(0n); // stayed 0, no over-slash / underflow
    expect(await contract.publisherAppealHeldWei(E5)).to.eq(0n); // bucket drained into jurors

    // ── Phase 5 — the H3 round-1 abandonment terminator (M22.2b). A first
    // appeal that tied (round 1), whose retrial window then closes with no
    // further appeal, previously matched NO terminator (triggerDefault needs
    // round 0, executeAppealFallback needed round 2, finalizeIfAppealWindow
    // needs AwaitingFinalization) → funds locked forever. H3 widened the
    // executeAppealFallback guard to revert ONLY at round 0, so round 1 now
    // routes into the SAME 50/50 fallback body as round 2. Drive a fresh escrow
    // (E6 on its own listing L3) to round-1 AwaitingRetrial via
    // raise → round-0 no-majority → carol tie-appeal → round-1 no-majority,
    // abandon, then fallback. Extends the harness; no storage added. ─────────
    let L3!: number;
    let E6!: bigint;
    await step("create L3 (Infinite) for the round-1 abandonment", async () => {
      L3 = await createInfiniteListing("M221-L3", 0xd3n);
    });
    await step("E6: carol buys L3", async () => {
      E6 = await buy(signers.carol, L3); // wallet-direct buy → escrow.buyer = carol EOA
    });
    await step("E6: carol raises dispute", async () => {
      await raise(signers.carol, E6);
    });
    await step("E6: round-0 no-majority verdict (+24h)", async () => {
      await ruleNoMajority(await disputeIdOf(E6)); // → AwaitingRetrial, appealRound 0
    });
    await step("E6: carol tie-appeals (round-1, free)", async () => {
      await appealViaProxy(
        contract,
        contractAddress,
        carolProxy,
        signers.carolBurner,
        E6,
        CourtTier.Small,
        0n,
      );
    });
    await step("E6: round-1 no-majority verdict (+24h)", async () => {
      await ruleNoMajority(await disputeIdOf(E6)); // → AwaitingRetrial, still appealRound 1
    });
    // The H3 state: AwaitingRetrial at appealRound 1. Pre-H3 executeAppealFallback
    // here REVERTED NotAtFallbackTrigger and the funds locked forever.
    expect((await contract.getEscrow(E6)).status).to.eq(EscrowStatus.AwaitingRetrial);
    expect(await courtContract.getAppealRound(await disputeIdOf(E6))).to.eq(1);

    // ZERO-CREDIT 50/50 fallback at round 1 — identical to round 2: splits the
    // price 50/50, refunds the buyer court stake + deterrence and the base stake,
    // touches the platform NOT AT ALL. All carol's tie-appeals were 0-stake so the
    // publisher appeal-held bucket is empty.
    let carolBeforeFb!: bigint;
    let aliceBeforeFb!: bigint;
    await step("E6: round-1 abandon → executeAppealFallback (H3; platform untouched)", async () => {
      await time.increase(TEST_WINDOWS.appealWindow + 10); // close the retrial window — carol abandons
      carolBeforeFb = await contract.getPendingBalance(signers.carol.address);
      aliceBeforeFb = await contract.getPendingBalance(signers.alice.address);
      const feeStoreBefore = ledger.feeStore;
      await contract.executeAppealFallback(E6); // H3: round 1 routes here (pre-H3 reverted)
      expect(ledger.feeStore, "round-1 fallback credits zero to feeStore").to.eq(feeStoreBefore);
    });
    expect(await contract.wasFallback(E6)).to.eq(true);
    const e6Half = costWei / 2n;
    const e6BuyerHalf = costWei - e6Half;
    // Buyer (carol): 50% of price + her court stake (cc, never grew — tie-appeals
    // free) + her deterrence (dt).
    expect((await contract.getPendingBalance(signers.carol.address)) - carolBeforeFb).to.eq(
      e6BuyerHalf + cc + dt,
    );
    // Seller (alice = publisher): 50% of price + the full base stake (cc+dt,
    // untouched on the fallback) + appeal-held residual (0).
    expect((await contract.getPendingBalance(signers.alice.address)) - aliceBeforeFb).to.eq(
      e6Half + cc + dt,
    );
    expect((await contract.listings(L3)).stakedWei).to.eq(0n); // base refunded to alice
    expect(await contract.publisherAppealHeldWei(E6)).to.eq(0n); // tie-appeals 0-stake → empty bucket
    expect(await contract.buyerCourtStakeWei(E6)).to.eq(0n); // court stake refunded

    // ── Phase 6 — the C2 multi-copy reserved-sibling fallback (M26.0b). The
    // Finding-1 surface the M22.1 baseline structurally AVOIDS: a no-majority
    // 50/50 fallback on ONE escrow while a RESERVED sibling is live on the SAME
    // multi-copy listing (Phase 3 kept its reserved E2 on its OWN listing L1).
    // Pre-fix `executeAppealFallback` unconditionally zeroed the shared base and
    // refunded ALL of it to the publisher, so on L4 `reservedStakeWei == cc+dt`
    // would exceed `stakedWei == 0` — tripping the `assertReservationWithinStake`
    // consistency seam. The VALUE equation stays balanced (the stolen base just
    // moves from `stakedWei` into alice's pending), so ONLY the closure catches
    // it. Post-fix the fallback refunds only the free base (0 here), the
    // reservation survives, and the sibling's buyer-wins finalize draws its
    // coverage from the intact base without underflow. Timing: E8's three
    // no-majority rounds advance +72h past E7's 24h dispute deadline, so E7
    // reaches its buyer-win verdict via the all-voted trigger (no advance) UP
    // FRONT and only FINALIZES after the fallback — the Phase 3 sequencing, now
    // with both escrows on ONE listing. Extends the harness; no storage added. ─
    let L4!: number;
    let E7!: bigint;
    let E8!: bigint;
    await step("create L4 (Infinite) for the reserved-sibling fallback", async () => {
      L4 = await createInfiniteListing("M260b-L4", 0xe4n);
    });
    await step("E7: dave buys L4 (RESERVES full coverage cc+dt)", async () => {
      E7 = await buy(signers.dave, L4, cc + dt);
    });
    // Reserved-sibling shape: reservedStakeWei[L4] == stakedWei == cc+dt while E7
    // is live — the closure asserts equality (not the vacuous 0 ≤ stake) for L4.
    expect(await contract.reservedStakeWei(L4)).to.eq(cc + dt);
    expect((await contract.getEscrow(E7)).reservedCoverageWei).to.eq(cc + dt);
    await step("E8: carol buys L4 (floor-0 fallback escrow)", async () => {
      E8 = await buy(signers.carol, L4, 0n);
    });
    await step("E7: dave raises dispute", async () => {
      await raise(signers.dave, E7);
    });
    // E7 → round-0 buyer-win via the all-voted trigger (NO advance) so E8's vote
    // windows survive; E7 stays reserved+live in AwaitingFinalization until its
    // finalize below (reservation released only in `_unlockStake`).
    await step("E7: round-0 BUYER-WINS verdict (3-0, no advance)", async () => {
      await ruleMajorityAllVoted(await disputeIdOf(E7), 2);
    });
    await step("E8: carol raises dispute", async () => {
      await raise(signers.carol, E8);
    });
    await step("E8: round-0 no-majority verdict (+24h)", async () => {
      await ruleNoMajority(await disputeIdOf(E8));
    });
    await step("E8: carol tie-appeals (round-1, free)", async () => {
      await appealViaProxy(
        contract,
        contractAddress,
        carolProxy,
        signers.carolBurner,
        E8,
        CourtTier.Small,
        0n,
      );
    });
    await step("E8: round-1 no-majority verdict (+24h)", async () => {
      await ruleNoMajority(await disputeIdOf(E8));
    });
    await step("E8: carol tie-appeals (round-2, free)", async () => {
      await appealViaProxy(
        contract,
        contractAddress,
        carolProxy,
        signers.carolBurner,
        E8,
        CourtTier.Small,
        0n,
      );
    });
    await step("E8: round-2 no-majority verdict (+24h)", async () => {
      await ruleNoMajority(await disputeIdOf(E8));
    });
    // ── THE C2 BUG-CATCH: fallback on E8 with E7's reservation LIVE on the same
    // base. Pre-fix `assertReservationWithinStake` fails INSIDE this step
    // (reservedStakeWei[L4]=cc+dt > stakedWei=0). The fallback credits feeStore
    // += 0 (platform untouched — the 50/50 griefing-deterrent), so the mirror is
    // asserted unchanged and NO mirror helper is called. ──────────────────────
    await step("E8: executeAppealFallback (reserved sibling survives; platform += 0)", async () => {
      await time.increase(TEST_WINDOWS.appealWindow + 10); // close the retrial window
      const feeStoreBefore = ledger.feeStore;
      await contract.executeAppealFallback(E8);
      expect(ledger.feeStore, "C2 fallback credits zero to feeStore").to.eq(feeStoreBefore);
    });
    expect(await contract.wasFallback(E8)).to.eq(true);
    // Reserved sibling's coverage survived — base NOT zeroed (the pre-fix bug).
    expect((await contract.listings(L4)).stakedWei).to.eq(cc + dt);
    expect(await contract.reservedStakeWei(L4)).to.eq(cc + dt);

    // Sibling E7 buyer-wins finalize draws its coverage from the SURVIVING base
    // (drawableBase = cc+dt → jurors cc + platform dt) WITHOUT underflow. Its
    // appeal window closed during E8's +72h.
    await step("E7: finalize BUYER-WINS (draws coverage from the intact base)", async () => {
      await mirrorBuyerWins(E7, 3n); // jurorPool = publisherCourtStakeWei[E7] = cc
      await contract.finalizeIfAppealWindowClosed(E7);
    });
    expect((await contract.listings(L4)).stakedWei).to.eq(0n); // base slashed for jurors+platform
    expect(await contract.reservedStakeWei(L4)).to.eq(0n); // reservation released in _unlockStake

    // Every settlement is terminal now: no escrow holds amount/deterrence, all
    // court stakes drained. Only pending + feeStore remain.
    for (const eid of ledger.escrowIds) {
      expect(await contract.buyerCourtStakeWei(eid)).to.eq(0n);
    }

    // ── end-of-run cross-check: the drained feeStore matches the mirror to the
    // wei (the seed's `ogWithdraw` round-trip, used once at the end). ────────
    await step("ogWithdraw cross-check: drained == mirror", async () => {
      const expected = ledger.feeStore;
      expect(expected).to.be.gt(0n); // sanity: real platform revenue accrued
      const before = await ethers.provider.getBalance(signers.deployer.address);
      const tx = await contract.connect(signers.deployer).ogWithdraw();
      const rcpt = await tx.wait();
      const gas = rcpt!.gasUsed * rcpt!.gasPrice;
      const after = await ethers.provider.getBalance(signers.deployer.address);
      const drained = after - before + gas;
      expect(drained, "ogWithdraw drained == feeStore mirror").to.eq(expected);
      ledger.feeStore = 0n; // mirror the on-chain zeroing (FHEListingsGate.sol :397)
    });
  });
});
