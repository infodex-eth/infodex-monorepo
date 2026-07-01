import {
  BurnerProxy,
  BurnerProxyFactory,
  BurnerRegistry,
  EscrowLib__factory,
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
  deployer: HardhatEthersSigner; // admin / arbitrator / OG
  alice: HardhatEthersSigner; // publisher
  bob: HardhatEthersSigner; // buyer
  ai1: HardhatEthersSigner;
  ai2: HardhatEthersSigner;
  aliceBurner: HardhatEthersSigner;
  bobBurner: HardhatEthersSigner;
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

/// Route an `appeal(escrowId, tier)` call through a buyer/publisher's
/// burner proxy. SR5 `appeal` calls `_resolveWallet()` to derive the
/// appellant, mirroring the create/buy/raise wiring.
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

describe("JurorCourt — SR5 appeals + final 50/50 fallback", () => {
  let signers: Signers;
  let contract: FHEListingsGate;
  let contractAddress: string;
  let courtContract: JurorCourt;
  let courtAddress: string;

  let registry: BurnerRegistry;
  let factory: BurnerProxyFactory;
  let aliceProxy: BurnerProxy;
  let aliceProxyAddr: string;
  let bobProxy: BurnerProxy;
  let bobProxyAddr: string;
  let voters: CourtVoters;
  // M25.0: the mock ETH/USD feed, re-seeded fresh before a `createListing` that
  // runs after the suite has time-travelled (the M7 second-listing case), so the
  // live price read does not trip the `MAX_PRICE_STALENESS` guard.
  let priceFeed: MockV3Aggregator;

  let priceCents: bigint;
  let cc: bigint;
  let dt: bigint;
  let stake: bigint;
  let costWei: bigint;

  before(async () => {
    const ethSigners = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[1],
      bob: ethSigners[2],
      ai1: ethSigners[3],
      ai2: ethSigners[4],
      aliceBurner: ethSigners[15],
      bobBurner: ethSigners[16],
      adminBurner: ethSigners[17],
      ai1Burner: ethSigners[18],
      ai2Burner: ethSigners[19],
    };
  });

  beforeEach(async () => {
    ({
      contract,
      address: contractAddress,
      courtContract,
      priceFeed,
    } = await deployGate(signers.deployer));
    courtAddress = await courtContract.getAddress();
    ({ registry, factory } = await deployBurnerStack(signers.deployer));
    await wireBurnerRegistry(signers.deployer, registry, contract, courtContract);
    await wireBurnerProxyFactory(signers.deployer, factory, contract, courtContract);
    // M16.0: wire AI voters + stand up the three juror burner proxies so
    // disputes finalize via the real encrypted-ballot + public-decryption path.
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
    ({ proxy: bobProxy, proxyAddr: bobProxyAddr } = await setupBurnerProxy(
      registry,
      factory,
      signers.bob,
      signers.bobBurner,
    ));
    void courtAddress;

    priceCents = 100_00n;
    cc = courtCostWeiFor(priceCents);
    dt = deterrenceWeiFor(priceCents);
    stake = cc + dt;
    costWei = priceCents * WEI_PER_CENT;
  });

  /// Create a listing → bob buys → bob raises dispute. Returns the
  /// `escrowId` (always 0 since one listing per test).
  async function openDispute(): Promise<bigint> {
    const enc = await encryptKey(contractAddress, aliceProxyAddr, 0xdeadn);
    const args: CreateListingArgs = [
      ethers.encodeBytes32String("SR5"),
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
    await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
      value: stake,
    });
    await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
    await contract
      .connect(signers.bob)
      .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: stake });
    return 0n;
  }

  /// Drive a majority verdict on dispute `disputeId`: admin + ai1 both vote
  /// `ruling` (ai2 abstains), then the window closes and anyone finalizes via
  /// public decryption. `ruling` = 1 (seller) or 2 (buyer). M16.0: the cast +
  /// finalize replaces the old admin `executeRuling` tally shortcut.
  async function ruleMajority(disputeId: bigint | number, ruling: 1 | 2) {
    const votes = ruling === 2 ? { admin: 2n, ai1: 2n } : { admin: 1n, ai1: 1n };
    await ruleViaCourt(courtContract, courtAddress, voters, disputeId, votes, signers.deployer);
  }

  /// Drive a no-majority verdict (1 seller + 1 buyer + 1 abstention).
  async function ruleNoMajority(disputeId: bigint | number) {
    await ruleViaCourt(
      courtContract,
      courtAddress,
      voters,
      disputeId,
      { admin: 1n, ai1: 2n },
      signers.deployer,
    );
  }

  describe("Eligibility & cost (game-theory.md §Appeals)", () => {
    it("Winner cannot appeal a majority verdict (OnlyLosingPartyMayAppeal)", async () => {
      await openDispute();
      await ruleMajority(0, 1); // seller wins → publisher is winner

      // publisher (winner) attempts to appeal — must revert.
      await expect(
        appealViaProxy(
          contract,
          contractAddress,
          aliceProxy,
          signers.aliceBurner,
          0,
          CourtTier.Small,
          2n * cc,
        ),
      ).to.be.revertedWithCustomError(contract, "OnlyLosingPartyMayAppeal");
    });

    it("Cross-tier ABI prep: appeal(_, Medium) reverts UnsupportedTierInV1", async () => {
      await openDispute();
      await ruleMajority(0, 1); // seller wins, bob (buyer) is loser
      await expect(
        appealViaProxy(
          contract,
          contractAddress,
          bobProxy,
          signers.bobBurner,
          0,
          CourtTier.Medium,
          2n * cc,
        ),
      ).to.be.revertedWithCustomError(courtContract, "UnsupportedTierInV1");
    });

    it("Cross-tier ABI prep: appeal(_, Large) reverts UnsupportedTierInV1", async () => {
      await openDispute();
      await ruleMajority(0, 1); // seller wins, bob (buyer) is loser
      await expect(
        appealViaProxy(
          contract,
          contractAddress,
          bobProxy,
          signers.bobBurner,
          0,
          CourtTier.Large,
          2n * cc,
        ),
      ).to.be.revertedWithCustomError(courtContract, "UnsupportedTierInV1");
    });

    it("Appeal-window enforcement: 24h after verdict reverts AppealWindowClosed", async () => {
      await openDispute();
      await ruleMajority(0, 1); // seller wins → bob = loser
      // 24h + 1s past verdict.
      await time.increase(24 * 60 * 60 + 5);
      await expect(
        appealViaProxy(
          contract,
          contractAddress,
          bobProxy,
          signers.bobBurner,
          0,
          CourtTier.Small,
          2n * cc,
        ),
      ).to.be.revertedWithCustomError(contract, "AppealWindowClosed");
    });

    it("Majority appeal requires exactly msg.value = appealCost (InvalidAppealStake)", async () => {
      await openDispute();
      await ruleMajority(0, 1); // seller wins → bob = loser

      // Under-pay.
      await expect(
        appealViaProxy(
          contract,
          contractAddress,
          bobProxy,
          signers.bobBurner,
          0,
          CourtTier.Small,
          2n * cc - 1n,
        ),
      ).to.be.revertedWithCustomError(contract, "InvalidAppealStake");
      // Over-pay.
      await expect(
        appealViaProxy(
          contract,
          contractAddress,
          bobProxy,
          signers.bobBurner,
          0,
          CourtTier.Small,
          2n * cc + 1n,
        ),
      ).to.be.revertedWithCustomError(contract, "InvalidAppealStake");
    });

    it("appealCost returns 2C for round-1 majority, 4C for round-2 majority, 0 for tie", async () => {
      await openDispute();
      // Round 0 majority verdict (seller wins).
      await ruleMajority(0, 1);
      expect(await courtContract.appealCost(0, "0x")).to.eq(2n * cc);

      // Bump round → 1. Bob (= round-0 loser) appeals.
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );
      // After round-1 appeal, vote has reset. Run round-1 verdict.
      await ruleMajority(0, 1); // seller wins again, bob still loser
      expect(await courtContract.appealCost(0, "0x")).to.eq(4n * cc);

      // After 2-round no-majority, appealCost == 0 (tie path)…
      // Test the tie path on a fresh dispute.
    });

    it("appealCost returns 0 on a no-majority verdict (tie/buyer-only path)", async () => {
      await openDispute();
      await ruleNoMajority(0);
      expect(await courtContract.appealCost(0, "0x")).to.eq(0n);
    });
  });

  describe("Round-1 majority appeals — own/contingent split", () => {
    it("Buyer appeals round-0 seller-win: ownTopUp=1C to buyer side, contingent=1C to publisher side", async () => {
      await openDispute();
      // publisherCourtStakeWei and buyerCourtStakeWei start at C.
      const pcsBefore = await contract.publisherCourtStakeWei(0);
      const bcsBefore = await contract.buyerCourtStakeWei(0);
      const listingBefore = await contract.listings(0);
      expect(pcsBefore).to.eq(cc);
      expect(bcsBefore).to.eq(cc);
      expect(listingBefore.stakedWei).to.eq(stake);

      await ruleMajority(0, 1); // seller wins → bob = loser
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );

      // After buyer appeal at 2C:
      //   - buyer-side += 1C own → 2C.
      //   - publisher-side += 1C contingent → 2C; the contingent ETH lands in
      //     the de-shared publisherAppealHeldWei[0] bucket (M22.2a/H2 — NOT
      //     listing.stakedWei, which carries base deterrence stake only).
      expect(await contract.buyerCourtStakeWei(0)).to.eq(2n * cc);
      expect(await contract.publisherCourtStakeWei(0)).to.eq(2n * cc);
      const listingAfter = await contract.listings(0);
      expect(listingAfter.stakedWei).to.eq(stake); // base only
      expect(await contract.publisherAppealHeldWei(0)).to.eq(cc); // bob's contingent de-shared

      const rc = await contract.appealContributions(0, 1);
      expect(rc.appellant).to.eq(signers.bob.address);
      expect(rc.ownTopUpWei).to.eq(cc);
      expect(rc.contingentToOpponentWei).to.eq(cc);

      // Vote state reset — dispute back in Waiting; escrow back to InDispute.
      const dispute = await courtContract.disputes(0);
      expect(dispute.appealRound).to.eq(1);
      expect(dispute.votesCast).to.eq(0);
      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.InDispute);
    });

    it("Publisher appeals round-0 buyer-win: ownTopUp=1C to publisher side, contingent=1C to buyer side", async () => {
      await openDispute();
      await ruleMajority(0, 2); // buyer wins → alice = loser
      await appealViaProxy(
        contract,
        contractAddress,
        aliceProxy,
        signers.aliceBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );

      expect(await contract.publisherCourtStakeWei(0)).to.eq(2n * cc);
      expect(await contract.buyerCourtStakeWei(0)).to.eq(2n * cc);
      const listingAfter = await contract.listings(0);
      // H2: alice's own-top-up (1C) lands in publisherAppealHeldWei[0], not the
      // shared base — listing.stakedWei stays at base deterrence stake.
      expect(listingAfter.stakedWei).to.eq(stake); // base only
      expect(await contract.publisherAppealHeldWei(0)).to.eq(cc); // alice's own-top-up de-shared

      const rc = await contract.appealContributions(0, 1);
      expect(rc.appellant).to.eq(signers.alice.address);
      expect(rc.ownTopUpWei).to.eq(cc);
      expect(rc.contingentToOpponentWei).to.eq(cc);
    });

    it("Round-2 majority appeal at 4C: ownTopUp=2C, contingent=2C", async () => {
      await openDispute();
      await ruleMajority(0, 1); // seller wins, bob = loser
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );
      await ruleMajority(0, 2); // round 1: buyer wins, alice = loser
      await appealViaProxy(
        contract,
        contractAddress,
        aliceProxy,
        signers.aliceBurner,
        0,
        CourtTier.Small,
        4n * cc,
      );

      const rc = await contract.appealContributions(0, 2);
      expect(rc.appellant).to.eq(signers.alice.address);
      expect(rc.ownTopUpWei).to.eq(2n * cc);
      expect(rc.contingentToOpponentWei).to.eq(2n * cc);

      // After round 2: both sides = 4C. H2: the publisher-side appeal ETH
      // (bob R1 contingent 1C + alice R2 own-top-up 2C = 3C) is de-shared into
      // publisherAppealHeldWei[0]; listing.stakedWei stays at base.
      expect(await contract.buyerCourtStakeWei(0)).to.eq(4n * cc);
      expect(await contract.publisherCourtStakeWei(0)).to.eq(4n * cc);
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(stake); // base only
      expect(await contract.publisherAppealHeldWei(0)).to.eq(3n * cc); // 1C contingent + 2C own
    });

    it("Cap: 3rd appeal at the terminal round is rejected (window closed; rounds capped at 2)", async () => {
      await openDispute();
      // Round 0 → 1 → 2 via majority verdicts.
      await ruleMajority(0, 1);
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );
      await ruleMajority(0, 1);
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        4n * cc,
      );
      await ruleMajority(0, 1); // round 2 (terminal)
      // 3rd appeal attempt — appeals are capped at 2. The terminal round opens a
      // 0-length appeal window, so the gate's window guard rejects the attempt
      // with AppealWindowClosed before the call reaches JurorCourt's
      // AppealRoundsExhausted backstop (which still guards `appeal` at
      // appealRound >= 2 as defense-in-depth, e.g. a same-block attempt).
      await expect(
        appealViaProxy(
          contract,
          contractAddress,
          bobProxy,
          signers.bobBurner,
          0,
          CourtTier.Small,
          8n * cc,
        ),
      ).to.be.revertedWithCustomError(contract, "AppealWindowClosed");
    });
  });

  // M22.2b (M1): a buyer who bought wallet-direct OR through a proxy can each
  // appeal. Pre-M1, `appeal` derived the appellant solely via
  // `_resolveWallet()` and compared it to `escrow.buyer`: a wallet-direct
  // appeal reverted on the EOA `_resolveWallet()` call, and a proxy-buy buyer
  // (`escrow.buyer == proxy`) never matched `_resolveWallet()` (== owner
  // wallet). The previously-only-working path (wallet-direct buy + proxy
  // appeal, i.e. openDispute + appealViaProxy, used throughout this file) must
  // stay green alongside both new paths.
  describe("M1 — buyer wallet-direct OR proxy-buy may appeal", () => {
    /// Buy + raise routed entirely through bob's burner proxy, so
    /// `escrow.buyer == bobProxy` — the canonical privacy flow the wallet-direct
    /// `openDispute` does not cover.
    async function openDisputeViaProxy(): Promise<bigint> {
      const enc = await encryptKey(contractAddress, aliceProxyAddr, 0xdeadn);
      const args: CreateListingArgs = [
        ethers.encodeBytes32String("M1"),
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
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stake,
      });
      // M22.3 (M-COVER): floor-0 proxy-buy (escrow.buyer == proxy). The
      // reservation guard is keyed on listingIdx, so it holds on this path too.
      const buyData = contract.interface.encodeFunctionData("buyListing", [0n, 0n]);
      await bobProxy
        .connect(signers.bobBurner)
        .executeBatch([{ to: contractAddress, value: costWei, data: buyData }], { value: costWei });
      const raiseData = contract.interface.encodeFunctionData("raiseDispute", [
        0n,
        CourtTier.Small,
        "ar://evidence",
      ]);
      await bobProxy
        .connect(signers.bobBurner)
        .executeBatch([{ to: contractAddress, value: stake, data: raiseData }], { value: stake });
      return 0n;
    }

    it("(a) wallet-direct buyer appeals wallet-direct (msg.sender == escrow.buyer EOA)", async () => {
      // openDispute() buys + raises wallet-direct → escrow.buyer = bob EOA.
      await openDispute();
      expect((await contract.getEscrow(0)).buyer).to.eq(signers.bob.address);
      await ruleMajority(0, 1); // seller wins → bob (buyer) is loser

      // Wallet-direct appeal. Pre-M1 this reverted inside _resolveWallet()
      // (BurnerProxy(bob EOA).burner() on a codeless address).
      await contract.connect(signers.bob).appeal(0, CourtTier.Small, { value: 2n * cc });

      // Appeal landed: round bumped, escrow reopened, buyer own-top-up to the
      // buyer side, contingent de-shared into publisherAppealHeldWei (bucket).
      const dispute = await courtContract.disputes(0);
      expect(dispute.appealRound).to.eq(1);
      expect((await contract.getEscrow(0)).status).to.eq(EscrowStatus.InDispute);
      expect(await contract.buyerCourtStakeWei(0)).to.eq(2n * cc);
      expect(await contract.publisherAppealHeldWei(0)).to.eq(cc);
      const rc = await contract.appealContributions(0, 1);
      expect(rc.appellant).to.eq(signers.bob.address);
    });

    it("(b) proxy-buy buyer appeals via the same proxy (msg.sender == escrow.buyer == proxy)", async () => {
      await openDisputeViaProxy();
      // escrow.buyer is the proxy, not bob's wallet — the privacy flow.
      expect((await contract.getEscrow(0)).buyer).to.eq(bobProxyAddr);
      await ruleMajority(0, 1); // seller wins → proxy-buyer is loser

      // Appeal via the same proxy. Pre-M1 this reverted OnlyLosingPartyMayAppeal
      // (_resolveWallet() == bob's wallet ≠ escrow.buyer == proxy).
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );

      const dispute = await courtContract.disputes(0);
      expect(dispute.appealRound).to.eq(1);
      expect((await contract.getEscrow(0)).status).to.eq(EscrowStatus.InDispute);
      expect(await contract.buyerCourtStakeWei(0)).to.eq(2n * cc);
      expect(await contract.publisherAppealHeldWei(0)).to.eq(cc);
      // The appellant resolves to the proxy (msg.sender) on the proxy-buy path.
      const rc = await contract.appealContributions(0, 1);
      expect(rc.appellant).to.eq(bobProxyAddr);
    });

    it("(c) regression: wallet-direct buy + proxy appeal (the previously-only-working path) stays green", async () => {
      await openDispute(); // escrow.buyer = bob EOA
      await ruleMajority(0, 1); // seller wins → bob = loser
      // _resolveWallet() == bob == escrow.buyer → matches.
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );
      const dispute = await courtContract.disputes(0);
      expect(dispute.appealRound).to.eq(1);
      const rc = await contract.appealContributions(0, 1);
      expect(rc.appellant).to.eq(signers.bob.address);
    });
  });

  describe("Tie / no-majority buyer-only appeals", () => {
    it("Buyer appeals tie at msg.value = 0; no RoundContribution; sides unchanged", async () => {
      await openDispute();
      await ruleNoMajority(0);
      // Status snapshot before tie-appeal.
      const escrowPre = await contract.getEscrow(0);
      expect(escrowPre.status).to.eq(EscrowStatus.AwaitingRetrial);

      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        0n,
      );

      // No contribution written.
      const rc = await contract.appealContributions(0, 1);
      expect(rc.appellant).to.eq(ethers.ZeroAddress);
      expect(rc.ownTopUpWei).to.eq(0n);
      expect(rc.contingentToOpponentWei).to.eq(0n);

      // Sides unchanged from initial.
      expect(await contract.publisherCourtStakeWei(0)).to.eq(cc);
      expect(await contract.buyerCourtStakeWei(0)).to.eq(cc);

      // Escrow back to InDispute, dispute round bumped, votes reset.
      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.InDispute);
      const dispute = await courtContract.disputes(0);
      expect(dispute.appealRound).to.eq(1);
      expect(dispute.votesCast).to.eq(0);
    });

    it("Publisher attempting a tie appeal reverts OnlyBuyerCanAppealTie", async () => {
      await openDispute();
      await ruleNoMajority(0);
      await expect(
        appealViaProxy(
          contract,
          contractAddress,
          aliceProxy,
          signers.aliceBurner,
          0,
          CourtTier.Small,
          0n,
        ),
      ).to.be.revertedWithCustomError(contract, "OnlyBuyerCanAppealTie");
    });

    it("Buyer attempting tie appeal with msg.value > 0 reverts InvalidAppealStake", async () => {
      await openDispute();
      await ruleNoMajority(0);
      await expect(
        appealViaProxy(
          contract,
          contractAddress,
          bobProxy,
          signers.bobBurner,
          0,
          CourtTier.Small,
          1n,
        ),
      ).to.be.revertedWithCustomError(contract, "InvalidAppealStake");
    });
  });

  describe("End-to-end verdict-flip 2-round traces (game-theory.md worked example)", () => {
    it("Final = seller (publisher) after buyer-then-publisher appeals — buyer net −(2C + D), publisher net −2C", async () => {
      await openDispute();
      const platformBefore = await contract.getPendingBalance(signers.deployer.address); // sanity reference
      void platformBefore;

      // Round 0: seller wins → bob (buyer) is loser.
      await ruleMajority(0, 1);
      // Bob appeals at 2C (own = 1C, contingent = 1C to publisher's side).
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );
      // Round 1: buyer wins → alice (publisher) is loser.
      await ruleMajority(0, 2);
      // Alice appeals at 4C (own = 2C, contingent = 2C to buyer's side).
      await appealViaProxy(
        contract,
        contractAddress,
        aliceProxy,
        signers.aliceBurner,
        0,
        CourtTier.Small,
        4n * cc,
      );
      // Round 2: seller wins (final). Bob = final loser.
      await ruleMajority(0, 1);

      // Terminal round (appealRound 2): no dead appeal window — finalize
      // immediately, no time-travel needed.
      await contract.finalizeIfAppealWindowClosed(0);

      // Conservation check from game-theory.md:
      //   buyer net: −(2C + D), publisher net: −2C, jurors: +4C, platform: +D.
      // Buyer's contingent (1C in publisher's stake) refunds to buyer (loser);
      // publisher's contingent (2C in buyer's stake) stays as forfeit.

      // Jurors paid out of loser=buyer's court stake = 4C. Each majority voter
      // gets 4C/2 = 2C.
      const adminPending = await contract.getPendingBalance(signers.deployer.address);
      const ai1Pending = await contract.getPendingBalance(signers.ai1.address);
      expect(adminPending).to.eq(2n * cc);
      expect(ai1Pending).to.eq(2n * cc);

      // Publisher (winner) recovers escrow.amount + their appeal own-top-ups
      // (2C from round 2, refunded from the publisherAppealHeldWei bucket).
      // The buyer's contingent (1C from round 1) refunds to the buyer — also
      // from the bucket. H2: base deterrence stake (cc + dt) is untouched on a
      // seller win, so the appeal refunds no longer come out of listing.stakedWei.
      //
      // Net to publisher's pending: escrow.amount (costWei) + 2C (appeal own)
      //   = costWei + 2C.
      const alicePending = await contract.getPendingBalance(signers.alice.address);
      expect(alicePending).to.eq(costWei + 2n * cc);

      // Buyer (loser) gets only the contingent refund (1C); no escrow.amount,
      // no deterrence (D goes to platform on buyer-loss).
      const bobPending = await contract.getPendingBalance(signers.bob.address);
      expect(bobPending).to.eq(cc);

      // Platform gets buyer's deterrence (D) only.
      // Verify via ogWithdraw round-trip.
      const ogBalBefore = await ethers.provider.getBalance(signers.deployer.address);
      const tx = await contract.connect(signers.deployer).ogWithdraw();
      const receipt = await tx.wait();
      const gas = receipt!.gasUsed * receipt!.gasPrice;
      const ogBalAfter = await ethers.provider.getBalance(signers.deployer.address);
      expect(ogBalAfter).to.eq(ogBalBefore + dt - gas);

      // listing.stakedWei post-finalize = base deterrence stake (cc + dt),
      // unchanged throughout. H2: the appeal ETH (bob's 1C R1 contingent +
      // alice's 2C R2 own-top-up = 3C) lived in publisherAppealHeldWei[0], NOT
      // listing.stakedWei, so finalize drains the 3C bucket (2C → alice, 1C →
      // bob) and never touches the base. (Pre-H2 the base was inflated to
      // (cc+dt)+3C then deducted back — same end value, co-mingled storage.)
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(cc + dt);

      // M21.1: per-round ruling history (ruling + 1 sentinel): R0 seller (2),
      // R1 buyer (3), R2 seller (2). d.finalRuling only retains the last round.
      expect(await courtContract.roundRuling(0, 0)).to.eq(2n);
      expect(await courtContract.roundRuling(0, 1)).to.eq(3n);
      expect(await courtContract.roundRuling(0, 2)).to.eq(2n);
      // Majority settlement → not a 50/50 fallback.
      expect(await contract.wasFallback(0)).to.eq(false);
    });

    it("Final = buyer after buyer-then-publisher appeals — buyer net −1C, publisher net −(3C + D)", async () => {
      await openDispute();
      // Round 0: seller wins → bob loser.
      await ruleMajority(0, 1);
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );
      // Round 1: buyer wins → alice loser.
      await ruleMajority(0, 2);
      await appealViaProxy(
        contract,
        contractAddress,
        aliceProxy,
        signers.aliceBurner,
        0,
        CourtTier.Small,
        4n * cc,
      );
      // Round 2: buyer wins (final). Alice = final loser.
      await ruleMajority(0, 2);

      // Terminal round (appealRound 2): immediately finalizable, no dead window.
      await contract.finalizeIfAppealWindowClosed(0);

      // Jurors get loser=publisher's court stake = 4C → 2C each.
      const adminPending = await contract.getPendingBalance(signers.deployer.address);
      const ai1Pending = await contract.getPendingBalance(signers.ai1.address);
      expect(adminPending).to.eq(2n * cc);
      expect(ai1Pending).to.eq(2n * cc);

      // Buyer (winner) gets: escrow.amount + (buyerCourtStakeWei - publisher's
      // contingent in buyer's side) + buyer's deterrence (D).
      //   buyerCourtStakeWei = 4C.
      //   publisher's contingent in buyer's side = 2C (R2).
      //   buyer refund from buyer's court side = 4C - 2C = 2C.
      //   plus D (deterrence refunds on buyer-wins).
      //   plus escrow.amount.
      // Total bob pending = costWei + 2C + D.
      const bobPending = await contract.getPendingBalance(signers.bob.address);
      expect(bobPending).to.eq(costWei + 2n * cc + dt);

      // Publisher (loser) gets only contingent refund (2C from R2 in buyer's
      // side refunds to alice).
      const alicePending = await contract.getPendingBalance(signers.alice.address);
      expect(alicePending).to.eq(2n * cc);

      // Platform = publisher's deterrence = D.
      const ogBalBefore = await ethers.provider.getBalance(signers.deployer.address);
      const tx = await contract.connect(signers.deployer).ogWithdraw();
      const receipt = await tx.wait();
      const gas = receipt!.gasUsed * receipt!.gasPrice;
      const ogBalAfter = await ethers.provider.getBalance(signers.deployer.address);
      expect(ogBalAfter).to.eq(ogBalBefore + dt - gas);

      // listing.stakedWei post-finalize: publisher (loser) is slashed for the
      // base-backed courtCost snapshot (cc → jurors) + deterrence (dt →
      // platform) = (cc + dt), draining the base to 0. H2: the appeal-held
      // portion (4C jurorPool − cc snapshot = 3C) is drained from the
      // publisherAppealHeldWei bucket, NOT the base; the 2C refund to alice
      // (contingent on buyer's side) comes from buyerCourtStakeWei. So the base
      // (cc + dt) reaches 0 while the 3C bucket funds the rest of the juror pool.
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(0n);

      // M21.1: per-round ruling history: R0 seller (2), R1 buyer (3), R2 buyer
      // (3). The final-round flip to buyer is the only one d.finalRuling keeps.
      expect(await courtContract.roundRuling(0, 0)).to.eq(2n);
      expect(await courtContract.roundRuling(0, 1)).to.eq(3n);
      expect(await courtContract.roundRuling(0, 2)).to.eq(3n);
      expect(await contract.wasFallback(0)).to.eq(false);
    });

    it("Same-side back-to-back trace (buyer appeals both rounds, seller wins final) — buyer net loss = 4C + D", async () => {
      await openDispute();
      // Round 0: seller wins → bob loser.
      await ruleMajority(0, 1);
      // Bob R1 appeal at 2C.
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );
      // Round 1: seller wins → bob still loser.
      await ruleMajority(0, 1);
      // Bob R2 appeal at 4C.
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        4n * cc,
      );
      // Round 2: seller wins (final). Bob = final loser.
      await ruleMajority(0, 1);

      // Terminal round (appealRound 2): immediately finalizable, no dead window.
      await contract.finalizeIfAppealWindowClosed(0);

      // Per game-theory.md: buyer's contingent contribs across both rounds
      // refund to buyer (1C from R1 + 2C from R2 = 3C); publisher net loss
      // = 0; jurors +4C; platform +D.
      // Buyer net loss: paid (cc + dt) initial + 2C R1 + 4C R2 = 7C + D.
      // Received: 3C contingent refund. Net loss = 4C + D.

      // Jurors = 4C → 2C each.
      const adminPending = await contract.getPendingBalance(signers.deployer.address);
      const ai1Pending = await contract.getPendingBalance(signers.ai1.address);
      expect(adminPending).to.eq(2n * cc);
      expect(ai1Pending).to.eq(2n * cc);

      // Publisher (winner) net = 0. publisher's appeal own_top_ups = 0
      // (alice never appealed). Publisher recovers escrow.amount.
      const alicePending = await contract.getPendingBalance(signers.alice.address);
      expect(alicePending).to.eq(costWei);

      // Bob: 3C contingent refund.
      const bobPending = await contract.getPendingBalance(signers.bob.address);
      expect(bobPending).to.eq(3n * cc);

      // Platform = D.
      const ogBalBefore = await ethers.provider.getBalance(signers.deployer.address);
      const tx = await contract.connect(signers.deployer).ogWithdraw();
      const receipt = await tx.wait();
      const gas = receipt!.gasUsed * receipt!.gasPrice;
      const ogBalAfter = await ethers.provider.getBalance(signers.deployer.address);
      expect(ogBalAfter).to.eq(ogBalBefore + dt - gas);

      // H2: the buyer's contingents (1C R1 + 2C R2 = 3C, on the publisher side)
      // live in publisherAppealHeldWei[0], so listing.stakedWei stays at base
      // (cc + dt) the whole time. Finalize (seller-wins): publisherAppealOwn = 0
      // (alice never appealed); loserContingentRefund = 3C (bob's contingents
      // refund to bob) — drained from the 3C bucket, base untouched. Post = (cc+dt).
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(cc + dt);

      // M21.1: per-round ruling history — seller wins all three rounds (2/2/2).
      expect(await courtContract.roundRuling(0, 0)).to.eq(2n);
      expect(await courtContract.roundRuling(0, 1)).to.eq(2n);
      expect(await courtContract.roundRuling(0, 2)).to.eq(2n);
      expect(await contract.wasFallback(0)).to.eq(false);
    });
  });

  describe("Final 50/50 fallback (executeAppealFallback)", () => {
    it("2 rounds of no-majority → terminal round splits 50/50 with no dead window, refunds all stakes, platform unchanged", async () => {
      await openDispute();
      // Round 0: no-majority.
      await ruleNoMajority(0);
      // Bob tie-appeals (free).
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        0n,
      );
      // Round 1: no-majority again.
      await ruleNoMajority(0);
      // Bob tie-appeals (free).
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        0n,
      );
      // Round 2: no-majority a third time.
      await ruleNoMajority(0);

      // Terminal round (appealRound 2): no dead appeal window — the fallback
      // runs immediately, no time-travel needed.
      await expect(contract.executeAppealFallback(0))
        .to.emit(contract, "FallbackSettled")
        .withArgs(0n, 0n);

      // M21.1: the 50/50 fallback flag is set, and each of the three
      // no-majority rounds stored ruling 0 as the +1 sentinel (1) — distinct
      // from an escrow that never ruled (0).
      expect(await contract.wasFallback(0)).to.eq(true);
      expect(await courtContract.roundRuling(0, 0)).to.eq(1n);
      expect(await courtContract.roundRuling(0, 1)).to.eq(1n);
      expect(await courtContract.roundRuling(0, 2)).to.eq(1n);

      // Bob's refunds: costWei/2 (split) + cc (buyer court stake, never
      // grew because all appeals were tie at 0) + dt (deterrence).
      const bobPending = await contract.getPendingBalance(signers.bob.address);
      expect(bobPending).to.eq(costWei / 2n + cc + dt);

      // Alice's refunds: costWei/2 (split) + stakedWei (= cc + dt).
      const alicePending = await contract.getPendingBalance(signers.alice.address);
      expect(alicePending).to.eq(costWei - costWei / 2n + cc + dt);

      // Platform untouched.
      await expect(contract.connect(signers.deployer).ogWithdraw()).to.be.revertedWithCustomError(
        contract,
        "FeeBalanceIs0",
      );

      // Listing.stakedWei zeroed.
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(0n);
    });

    it("executeAppealFallback before 2 rounds reach AwaitingRetrial reverts NotInAppealableState", async () => {
      await openDispute();
      await ruleMajority(0, 1); // majority verdict → AwaitingFinalization
      await time.increase(24 * 60 * 60 + 10);
      await expect(contract.executeAppealFallback(0)).to.be.revertedWithCustomError(
        contract,
        "NotInAppealableState",
      );
    });

    it("executeAppealFallback before the appeal window expires reverts AppealWindowStillOpen (non-terminal round)", async () => {
      await openDispute();
      // Round-1 no-majority (one tie-appeal) is NON-terminal, so it still opens
      // the full 24h appeal window — calling the fallback before it closes must
      // revert. (The terminal round 2 carries a 0-length window by design; see
      // the "Terminal round has no dead appeal window" suite.)
      await ruleNoMajority(0);
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        0n,
      );
      await ruleNoMajority(0); // round 1 → AwaitingRetrial, retrialDeadline = now + 24h
      // Window NOT yet closed.
      await expect(contract.executeAppealFallback(0)).to.be.revertedWithCustomError(
        contract,
        "AppealWindowStillOpen",
      );
    });

    it("executeAppealFallback at round 0 reverts NotAtFallbackTrigger", async () => {
      await openDispute();
      await ruleNoMajority(0);
      // Still at appealRound 0 — no appeal yet. M22.2b (H3): the guard reverts
      // ONLY at round 0 (this case), which stays owned by
      // triggerDefaultFinalization. A round-1 AwaitingRetrial abandonment no
      // longer reverts here — it routes to the 50/50 fallback (covered by the
      // round-1 fallback path in test/SolvencyInvariant.ts).
      await time.increase(24 * 60 * 60 + 10);
      await expect(contract.executeAppealFallback(0)).to.be.revertedWithCustomError(
        contract,
        "NotAtFallbackTrigger",
      );
    });
  });

  describe("Finalize-after-window guards", () => {
    it("finalizeIfAppealWindowClosed before 24h reverts AppealWindowStillOpen", async () => {
      await openDispute();
      await ruleMajority(0, 1);
      // No time advance.
      await expect(contract.finalizeIfAppealWindowClosed(0)).to.be.revertedWithCustomError(
        contract,
        "AppealWindowStillOpen",
      );
    });

    it("finalizeIfAppealWindowClosed on AwaitingRetrial reverts NotInAppealableState", async () => {
      await openDispute();
      await ruleNoMajority(0);
      await time.increase(24 * 60 * 60 + 10);
      await expect(contract.finalizeIfAppealWindowClosed(0)).to.be.revertedWithCustomError(
        contract,
        "NotInAppealableState",
      );
    });
  });

  // ────────────────────────────────────────────────────────────────────
  // Terminal-round fix — appeals cap at appealRound == 2, so after the
  // terminal round NO appeal can succeed. The gate passes a 0-length appeal
  // window for that round (retrialDeadline == block.timestamp) and the
  // terminators use a strict `<` window guard, so the verdict is finalizable
  // immediately — no dead 24h wait. Non-terminal rounds (0, 1) keep the full
  // window. Settlement stays deferred + permissionless (M16: no funds in rule()).
  // ────────────────────────────────────────────────────────────────────
  describe("Terminal round has no dead appeal window", () => {
    const bobAppeal = (value: bigint) =>
      appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        value,
      );

    it("terminal majority verdict is finalizable immediately — no time-travel", async () => {
      await openDispute();
      await ruleMajority(0, 1); // round 0
      await bobAppeal(2n * cc);
      await ruleMajority(0, 1); // round 1
      await bobAppeal(4n * cc);
      await ruleMajority(0, 1); // round 2 (terminal)

      // The terminal verdict opened a 0-length window: retrialDeadline is not in
      // the future (it equals the verdict block timestamp).
      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.AwaitingFinalization);
      expect(escrow.retrialDeadline).to.be.lte(BigInt(await time.latest()));

      // No time-travel: finalize settles in the next block.
      await expect(contract.finalizeIfAppealWindowClosed(0)).to.not.be.reverted;
      expect((await contract.getEscrow(0)).status).to.eq(EscrowStatus.DisputeEndedPublisherWon);
    });

    it("terminal no-majority tie is finalizable immediately via executeAppealFallback — no time-travel", async () => {
      await openDispute();
      await ruleNoMajority(0); // round 0
      await bobAppeal(0n);
      await ruleNoMajority(0); // round 1
      await bobAppeal(0n);
      await ruleNoMajority(0); // round 2 (terminal)

      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.AwaitingRetrial);
      expect(escrow.retrialDeadline).to.be.lte(BigInt(await time.latest()));

      await expect(contract.executeAppealFallback(0)).to.not.be.reverted;
      expect(await contract.wasFallback(0)).to.eq(true);
    });

    it("non-terminal rounds (0 and 1) STILL impose the appeal window", async () => {
      await openDispute();
      await ruleMajority(0, 1); // round 0 (non-terminal) → full 24h window
      expect((await contract.getEscrow(0)).retrialDeadline).to.be.gt(BigInt(await time.latest()));
      await expect(contract.finalizeIfAppealWindowClosed(0)).to.be.revertedWithCustomError(
        contract,
        "AppealWindowStillOpen",
      );

      await bobAppeal(2n * cc);
      await ruleMajority(0, 1); // round 1 (non-terminal) → still a full 24h window
      expect((await contract.getEscrow(0)).retrialDeadline).to.be.gt(BigInt(await time.latest()));
      await expect(contract.finalizeIfAppealWindowClosed(0)).to.be.revertedWithCustomError(
        contract,
        "AppealWindowStillOpen",
      );
    });
  });

  describe("triggerDefaultFinalization (round-0 abandon path)", () => {
    /// Variant of `openDispute` that uses a 1-copy listing so the listing
    /// reaches Sold on buy, exercising the sold-out refund branch of
    /// `_unlockStake` post-trigger.
    async function openDisputeOneCopy(): Promise<bigint> {
      const enc = await encryptKey(contractAddress, aliceProxyAddr, 0xdeadn);
      const args: CreateListingArgs = [
        ethers.encodeBytes32String("SR5-1"),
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
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stake,
      });
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: stake });
      return 0n;
    }

    /// Generic listing factory for the multi-listing / under-staked fixtures.
    async function makeListing(opts: {
      title: string;
      priceCents: bigint;
      copies: number;
      numCopies: bigint;
      stake: bigint;
      clearKey: bigint;
    }): Promise<void> {
      const enc = await encryptKey(contractAddress, aliceProxyAddr, opts.clearKey);
      const args: CreateListingArgs = [
        ethers.encodeBytes32String(opts.title),
        opts.priceCents,
        opts.copies,
        ReleaseStrategy.SoftFinality,
        opts.numCopies,
        enc.handles[0] as unknown as string,
        enc.inputProof as unknown as string,
        TEST_IV,
        TEST_MANIFEST_ID,
        "ipfs://dummy",
      ];
      // M25.0: `createListing` reads the live ETH/USD feed. The M7 test calls
      // this AFTER ~24h+ of `time.increase`, which would otherwise leave the
      // mock round stale (> MAX_PRICE_STALENESS). Re-seed it fresh at the SAME
      // $2000 (no wei-math change) right before the create.
      await priceFeed.updateAnswer(TEST_WINDOWS.ethPriceUsd8Dec);
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: opts.stake,
      });
    }

    // ────────────────────────────────────────────────────────────────────
    // Test 1 — happy path
    // ────────────────────────────────────────────────────────────────────
    it("Round-0 abandon (1-copy, no-majority): seller-wins default, courtCost to platform + deterrence refund, sold-out refund", async () => {
      await openDisputeOneCopy();
      await ruleNoMajority(0);
      await time.increase(24 * 60 * 60 + 10);

      const dfTx = await contract.triggerDefaultFinalization(0);
      await expect(dfTx).to.emit(contract, "DefaultFinalized").withArgs(0n);
      // Bug fix: the old Ruling(_, 0, 1) overload — disputeID hard-coded to 0,
      // colliding with the legitimate dispute 0 — is gone.
      await expect(dfTx).to.not.emit(contract, "Ruling");

      // Seller pending = escrow.amount (costWei) + listing.stakedWei refunded
      // via _unlockStake sold-out branch (stake untouched on a seller-win).
      expect(await contract.getPendingBalance(signers.alice.address)).to.eq(costWei + stake);
      // M22.4 (M7): the abandoned no-majority verdict is court indecision, not
      // buyer fault — the buyer's deterrence (dt) refunds to pending (was 0).
      expect(await contract.getPendingBalance(signers.bob.address)).to.eq(dt);

      // M22.4 (M7): platform keeps ONLY the courtCost (cc), not the whole C+D —
      // round-trip via ogWithdraw. (buyerDisputeFee = cc+dt = stake at round 0.)
      const ogBalBefore = await ethers.provider.getBalance(signers.deployer.address);
      const tx = await contract.connect(signers.deployer).ogWithdraw();
      const receipt = await tx.wait();
      const gas = receipt!.gasUsed * receipt!.gasPrice;
      const ogBalAfter = await ethers.provider.getBalance(signers.deployer.address);
      expect(ogBalAfter).to.eq(ogBalBefore + cc - gas);

      // Listing drained, escrow terminal.
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(0n);
      expect(listing.liveEscrowCount).to.eq(0);
      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.DisputeEndedPublisherWon);

      // Mappings zeroed (hygiene cleanup). M22.3 (M6): capAtRaiseWei retired —
      // reputation now snapshots at buy via escrow.reservedCoverageWei.
      expect(await contract.publisherCourtStakeWei(0)).to.eq(0n);
      expect(await contract.buyerCourtStakeWei(0)).to.eq(0n);
    });

    // ────────────────────────────────────────────────────────────────────
    // Test 2 — Bug 1 regression: round-2 race
    // ────────────────────────────────────────────────────────────────────
    it("Round-2 no-majority: triggerDefaultFinalization reverts; executeAppealFallback still wins (no race)", async () => {
      await openDispute();
      await ruleNoMajority(0);
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        0n,
      );
      await ruleNoMajority(0);
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        0n,
      );
      // appealRound = 2 (terminal) → 0-length appeal window, so no time-travel
      // is needed for the triggerDefaultFinalization revert or the fallback.
      await ruleNoMajority(0);

      await expect(contract.triggerDefaultFinalization(0)).to.be.revertedWithCustomError(
        contract,
        "DefaultFinalizationOnlyIfNoDispute",
      );
      await expect(contract.executeAppealFallback(0)).to.not.be.reverted;
    });

    // ────────────────────────────────────────────────────────────────────
    // Test 3 — Bug 1 regression: round-1 majority verdict
    // ────────────────────────────────────────────────────────────────────
    it("Round-1 majority verdict (appealRound > 0) reverts DefaultFinalizationOnlyIfNoDispute", async () => {
      await openDispute();
      await ruleMajority(0, 1); // round 0 → bob is loser
      await appealViaProxy(
        contract,
        contractAddress,
        bobProxy,
        signers.bobBurner,
        0,
        CourtTier.Small,
        2n * cc,
      );
      await ruleMajority(0, 1); // round 1 majority → AwaitingFinalization
      await time.increase(24 * 60 * 60 + 10);

      await expect(contract.triggerDefaultFinalization(0)).to.be.revertedWithCustomError(
        contract,
        "DefaultFinalizationOnlyIfNoDispute",
      );
      // Sanity: the canonical settlement path for round-1 majority works.
      await expect(contract.finalizeIfAppealWindowClosed(0)).to.not.be.reverted;
    });

    // ────────────────────────────────────────────────────────────────────
    // Test 4 — forceFinalize status guard
    // ────────────────────────────────────────────────────────────────────
    it("Round-0 AwaitingFinalization (majority, no appeal yet) reverts InvalidState from forceFinalize", async () => {
      await openDispute();
      await ruleMajority(0, 1); // → AwaitingFinalization, appealRound still 0
      await time.increase(24 * 60 * 60 + 10);

      // Round guard passes (0); EscrowLib's forceFinalize requires
      // AwaitingRetrial → bubbles InvalidState.
      await expect(contract.triggerDefaultFinalization(0)).to.be.revertedWithCustomError(
        EscrowLib__factory.connect(contractAddress, signers.deployer),
        "InvalidState",
      );
    });

    // ────────────────────────────────────────────────────────────────────
    // Test 5 — deadline guard
    // ────────────────────────────────────────────────────────────────────
    it("Round-0 AwaitingRetrial but window still open reverts DisputeWindowStillOpen", async () => {
      await openDispute();
      await ruleNoMajority(0); // → AwaitingRetrial, retrialDeadline = now + 24h
      // No time advance.
      await expect(contract.triggerDefaultFinalization(0)).to.be.revertedWithCustomError(
        EscrowLib__factory.connect(contractAddress, signers.deployer),
        "DisputeWindowStillOpen",
      );
    });

    // ────────────────────────────────────────────────────────────────────
    // Test 6 — never disputed
    // ────────────────────────────────────────────────────────────────────
    it("Escrow that was never disputed reverts NotInAppealableState (no escrowDispute entry)", async () => {
      // Create + buy, but skip raiseDispute. escrowDispute[0] stays at 0.
      await makeListing({
        title: "SR5-ND",
        priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        stake,
        clearKey: 0xbeefn,
      });
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });

      await expect(contract.triggerDefaultFinalization(0)).to.be.revertedWithCustomError(
        contract,
        "NotInAppealableState",
      );
    });

    // ────────────────────────────────────────────────────────────────────
    // Test 7 — M22.4 (M7): a buyer-abandoned no-majority verdict credits ZERO
    // reputation and refunds the buyer's deterrence (court indecision is not a
    // finding of buyer fault). Supersedes the old "reputation uses buy-time
    // reservedCoverageWei" assert: that test sourced rep FROM the abandonment
    // path, which M7 now credits nothing — so the abandonment path can no
    // longer demonstrate the M6 cap (that lives in FHEListingsGate §6.1 / the
    // §M-COVER topUp test, both on the approveDelivery path).
    // ────────────────────────────────────────────────────────────────────
    it("M7: buyer-abandoned no-majority credits ZERO reputation and refunds the buyer's deterrence", async () => {
      // Under-staked at create: stake = cc only (< cc + dt). Price-derived
      // snapshots are still cc / dt, so buyerDisputeFee = cc + dt at raise.
      await makeListing({
        title: "SR5-US",
        priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        stake: cc,
        clearKey: 0xc0den,
      });
      // M22.4 (M-REP): create site keeps the aggregate in sync.
      expect(await contract.publisherLockedStakeWei(signers.alice.address)).to.eq(cc);

      await contract.connect(signers.bob).buyListing(0n, cc, { value: costWei });
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: stake });

      // reservedCoverageWei still snapshots the (under-staked) cap = cc at buy —
      // but M7 means it is never credited on the abandonment path below.
      expect((await contract.getEscrow(0)).reservedCoverageWei).to.eq(cc);

      await ruleNoMajority(0); // AwaitingRetrial

      // Post-raise top-up: bob raises the listing stake well past the ceiling.
      // M22.4 (M-REP): topUp site keeps the aggregate in sync (cc → cc + 2dt).
      // The abandonment still credits zero rep regardless of the bumped stake.
      await contract.connect(signers.bob).topUpStake(0n, { value: dt * 2n });
      expect(await contract.publisherLockedStakeWei(signers.alice.address)).to.eq(cc + dt * 2n);

      await time.increase(24 * 60 * 60 + 10);
      await contract.triggerDefaultFinalization(0);

      // M22.4 (M7): the platform keeps ONLY the courtCost; the buyer's
      // deterrence refunds to pendingWithdrawals[buyer]. bob paid the dispute
      // fee directly (wallet-direct B1 buyer), made no other claim, so his
      // pending is exactly the refunded deterrence dt.
      expect(await contract.getPendingBalance(signers.bob.address)).to.eq(dt);

      // Create a 2nd listing (B) for alice. Use $1000 price, half-staked so
      // honestyB does NOT saturate at 10000 — keeps any rn contribution visible.
      const priceB = 1000_00n;
      const ccB = courtCostWeiFor(priceB);
      const dtB = deterrenceWeiFor(priceB);
      const stB = ccB / 2n; // under-staked → liquidB < 10000
      await makeListing({
        title: "SR5-B",
        priceCents: priceB,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        stake: stB,
        clearKey: 0xb00bn,
      });

      // M22.4 (M7): the abandoned dispute credited ZERO success reputation, so
      // rn = 0 and listing B's honesty term sees no boost.
      const expectedRn = 0n;
      const liquidB = (stB * 10000n) / ccB;
      let honestyB = ((stB + expectedRn) * 10000n) / (ccB + dtB);
      if (honestyB > 10000n) honestyB = 10000n;
      const expectedTrust = liquidB / 2n + honestyB / 2n;
      expect(await contract.getTrustValue(1n)).to.eq(expectedTrust);

      // Pre-M7 the abandonment credited rn = reservedCoverageWei = cc, which
      // would have lifted B's honesty term — confirm that value DIVERGES, so
      // the test is sensitive to the dropped credit.
      const preM7Rn = cc;
      let preM7HonestyB = ((stB + preM7Rn) * 10000n) / (ccB + dtB);
      if (preM7HonestyB > 10000n) preM7HonestyB = 10000n;
      const preM7Trust = liquidB / 2n + preM7HonestyB / 2n;
      expect(preM7Trust).to.not.eq(expectedTrust);
    });

    // ────────────────────────────────────────────────────────────────────
    // Test 8 — multi-copy: stake refund deferred until last live escrow
    // ────────────────────────────────────────────────────────────────────
    it("N=2 with two live escrows: trigger on one keeps stake; second settle releases it", async () => {
      // 2-copy listing; bob (escrow 0) and ai1 (escrow 1) both buy. After
      // 2nd buy listing flips to Sold but liveEscrowCount = 2.
      await makeListing({
        title: "SR5-N2",
        priceCents,
        copies: NumCopiesCategory.N,
        numCopies: 2n,
        stake,
        clearKey: 0xa1cen, // n at the end is for bigint
      });
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await contract.connect(signers.ai1).buyListing(0n, 0n, { value: costWei });
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: stake });
      await ruleNoMajority(0);
      await time.increase(24 * 60 * 60 + 10);

      await contract.triggerDefaultFinalization(0);

      // listing.stakedWei NOT refunded (liveEscrowCount still 1).
      const midListing = await contract.listings(0);
      expect(midListing.stakedWei).to.eq(stake);
      expect(midListing.liveEscrowCount).to.eq(1);
      // Seller pending so far: only escrow.amount, NOT stake.
      expect(await contract.getPendingBalance(signers.alice.address)).to.eq(costWei);

      // ai1 approves escrow 1 → _unlockStake's sold-out branch fires.
      await contract.connect(signers.ai1).approveDelivery(1, 10);

      const finalListing = await contract.listings(0);
      expect(finalListing.stakedWei).to.eq(0n);
      expect(finalListing.liveEscrowCount).to.eq(0);
      // Seller pending = 2*costWei + stake.
      expect(await contract.getPendingBalance(signers.alice.address)).to.eq(2n * costWei + stake);
    });

    // ────────────────────────────────────────────────────────────────────
    // Test 9 — caller permissioning (un-gated by design)
    // ────────────────────────────────────────────────────────────────────
    it("Any EOA (non-buyer, non-seller, non-OG) can call triggerDefaultFinalization", async () => {
      await openDisputeOneCopy();
      await ruleNoMajority(0);
      await time.increase(24 * 60 * 60 + 10);

      // ai2 is unrelated to the escrow and not the OG.
      await expect(contract.connect(signers.ai2).triggerDefaultFinalization(0)).to.not.be.reverted;

      // Settlement happened correctly: seller got costWei + stake.
      expect(await contract.getPendingBalance(signers.alice.address)).to.eq(costWei + stake);
    });

    // ────────────────────────────────────────────────────────────────────
    // Test 10 — ETH conservation invariant after happy-path trigger
    // ────────────────────────────────────────────────────────────────────
    it("Contract ETH balance == pendingWithdrawals + feeStoreBalanceWei + listing.stakedWei (no orphans)", async () => {
      await openDisputeOneCopy();
      await ruleNoMajority(0);
      await time.increase(24 * 60 * 60 + 10);
      await contract.triggerDefaultFinalization(0);

      // No appeals → only ETH inflows were stake (create), costWei (buy),
      // stake (raise). Expected contract balance = 2*stake + costWei.
      const contractBal = await ethers.provider.getBalance(contractAddress);

      // Sum of accounted-for ETH.
      const alicePending = await contract.getPendingBalance(signers.alice.address);
      const bobPending = await contract.getPendingBalance(signers.bob.address);
      const ai1Pending = await contract.getPendingBalance(signers.ai1.address);
      const ai2Pending = await contract.getPendingBalance(signers.ai2.address);
      const deployerPending = await contract.getPendingBalance(signers.deployer.address);
      const listing = await contract.listings(0);
      // feeStoreBalanceWei is private; round-trip via ogWithdraw to read it.
      const ogBalBefore = await ethers.provider.getBalance(signers.deployer.address);
      const tx = await contract.connect(signers.deployer).ogWithdraw();
      const receipt = await tx.wait();
      const gas = receipt!.gasUsed * receipt!.gasPrice;
      const ogBalAfter = await ethers.provider.getBalance(signers.deployer.address);
      const feeStore = ogBalAfter - ogBalBefore + gas;

      const accounted =
        alicePending +
        bobPending +
        ai1Pending +
        ai2Pending +
        deployerPending +
        feeStore +
        listing.stakedWei;
      expect(accounted).to.eq(contractBal);
    });
  });

  // M22.0 (L5): the juror-payout dust sweep. Before L5, `jurorPool /
  // majority.length` stranded the remainder in the contract; now it is swept to
  // `feeStoreBalanceWei` so the solvency books are exactly tight (precondition
  // for M22.1's exact balance equation). Requires majority.length to NOT divide
  // the pool — the existing suites use a 2-juror majority over even pools (no
  // dust), so this is the first scenario that exercises the remainder.
  describe("M22.0 (L5) — juror-payout dust swept to fee store", () => {
    it("3-juror indivisible pool: per-head payout unchanged, no wei stranded", async () => {
      await openDispute(); // price 100_00 → jurorPool = cc = 4e15 (≡ 1 mod 3)
      // All three jurors vote seller → majority.length = 3 (the all-voted trigger
      // marks the round decryptable with no window wait).
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 1n, ai1: 1n, ai2: 1n },
        signers.deployer,
        { allVoted: true },
      );
      await time.increase(24 * 60 * 60 + 10);

      const contractBal = await ethers.provider.getBalance(contractAddress);
      await contract.finalizeIfAppealWindowClosed(0);

      // Seller-wins jurorPool = buyerCourtStakeWei = cc; floor-divided 3 ways.
      const jurorPool = cc;
      const payoutPerJuror = jurorPool / 3n;
      const dust = jurorPool - payoutPerJuror * 3n;
      expect(dust).to.be.gt(0n); // this scenario genuinely has a remainder

      // Per-head payout is the unchanged floor division (admin = deployer wallet).
      expect(await contract.getPendingBalance(signers.deployer.address)).to.eq(payoutPerJuror);
      expect(await contract.getPendingBalance(signers.ai1.address)).to.eq(payoutPerJuror);
      expect(await contract.getPendingBalance(signers.ai2.address)).to.eq(payoutPerJuror);

      // The buyer's deterrence + the swept dust land in the fee store
      // (read via the ogWithdraw round-trip — feeStoreBalanceWei is private).
      const ogBalBefore = await ethers.provider.getBalance(signers.deployer.address);
      const tx = await contract.connect(signers.deployer).ogWithdraw();
      const receipt = await tx.wait();
      const gas = receipt!.gasUsed * receipt!.gasPrice;
      const ogBalAfter = await ethers.provider.getBalance(signers.deployer.address);
      const feeStore = ogBalAfter - ogBalBefore + gas;
      expect(feeStore).to.eq(dt + dust);

      // No wei stranded: the pre-withdraw contract balance reconciles exactly
      // (alice = publisher gets escrow.amount on seller-win; bob = 0). Without
      // the L5 sweep this equality is off by `dust`.
      const alicePending = await contract.getPendingBalance(signers.alice.address);
      const bobPending = await contract.getPendingBalance(signers.bob.address);
      const listing = await contract.listings(0);
      const accounted =
        alicePending +
        bobPending +
        payoutPerJuror * 3n + // the three juror credits
        feeStore +
        listing.stakedWei;
      expect(accounted).to.eq(contractBal);
    });
  });

  // ────────────────────────────────────────────────────────────────────
  // M26.0b (C2) — coverage-aware `executeAppealFallback`. On a multi-copy
  // (Infinite) listing `listing.stakedWei` is the SHARED base backing every
  // concurrent escrow, and `reservedStakeWei[idx] = Σ reservedCoverageWei`
  // over the live escrows. The pre-fix fallback unconditionally zeroed the
  // shared base and refunded ALL of it to the publisher — stealing a live
  // sibling's reserved coverage and underflow-locking that sibling's
  // settlement / any new buy / the trust read. The fix refunds only the FREE
  // base (`stakedWei − reservedStakeWei[idx]`), full-zero gated behind
  // `liveEscrowCount == 1`, so `reservedStakeWei ≤ stakedWei` survives.
  //
  // Timing: each `ruleNoMajority` closes the vote window (+24h), so bob's
  // three no-majority rounds advance +72h — past the reserved sibling's 24h
  // `disputeDeadline`. So carol raises + reaches a 3-0 all-voted buyer-win
  // (AwaitingFinalization, NO time advance) UP FRONT and only FINALIZES after
  // the fallback (mirrors SolvencyInvariant's Phase 3). Her escrow stays
  // reserved+live through the fallback (reservation released only in
  // `_unlockStake` at finalize).
  // ────────────────────────────────────────────────────────────────────
  describe("Multi-copy reserved-sibling fallback (C2)", () => {
    /// Infinite listing by alice, stake = cc+dt — one shared base for carol's
    /// reserved escrow + bob's floor-0 fallback escrow.
    async function createInfinite(): Promise<void> {
      const enc = await encryptKey(contractAddress, aliceProxyAddr, 0xc2n);
      const args: CreateListingArgs = [
        ethers.encodeBytes32String("C2"),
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
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stake,
      });
    }

    /// 3-0 all-voted verdict (no time advance — keeps concurrent windows alive).
    async function ruleAllVoted(disputeId: bigint | number, ruling: 1 | 2) {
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

    it("no-majority fallback on one escrow preserves a reserved sibling's coverage (no over-withdraw / no underflow)", async () => {
      const ethSigners = await ethers.getSigners();
      const carol = ethSigners[5]; // reserved buyer (no proxy needed)
      const dave = ethSigners[6]; // fresh post-fallback buyer

      await createInfinite();

      // carol RESERVES the full slash-worth (cc+dt) → escrow 0,
      // reservedStakeWei[0] = cc+dt. bob buys FLOOR-0 → escrow 1 (the sibling
      // driven to fallback; its own reservedCoverageWei = 0).
      await contract.connect(carol).buyListing(0n, cc + dt, { value: costWei });
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      expect(await contract.reservedStakeWei(0)).to.eq(cc + dt);
      expect((await contract.getEscrow(0n)).reservedCoverageWei).to.eq(cc + dt);
      expect((await contract.getEscrow(1n)).reservedCoverageWei).to.eq(0n);

      // Dispute-id mapping: bob raises first (dispute 0, escrow 1); carol raises
      // second (dispute 1, escrow 0). ruleNoMajority/ruleAllVoted take the
      // DISPUTE id; appeal/executeAppealFallback/finalize take the ESCROW id.
      await contract
        .connect(signers.bob)
        .raiseDispute(1, CourtTier.Small, "ar://evidence", { value: stake });
      await contract
        .connect(carol)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: stake });

      // carol → 3-0 buyer-win up front (no advance) → AwaitingFinalization; her
      // coverage stays reserved+live (finalized only after the fallback).
      await ruleAllVoted(1, 2);
      expect((await contract.getEscrow(0n)).status).to.eq(EscrowStatus.AwaitingFinalization);

      // Drive bob's escrow 1 to terminal (round-2) no-majority. bob bought
      // wallet-direct, so he appeals wallet-direct (value 0 = free tie-appeal).
      await ruleNoMajority(0);
      await contract.connect(signers.bob).appeal(1, CourtTier.Small, { value: 0n });
      await ruleNoMajority(0);
      await contract.connect(signers.bob).appeal(1, CourtTier.Small, { value: 0n });
      await ruleNoMajority(0);

      // ── C2 fallback: escrow 1 (floor-0) settles 50/50 while carol's escrow 0
      // holds a LIVE cc+dt reservation on the same shared base. ──────────────
      const alicePendingBefore = await contract.getPendingBalance(signers.alice.address);
      await expect(contract.executeAppealFallback(1))
        .to.emit(contract, "FallbackSettled")
        .withArgs(1n, 0n);
      const alicePendingAfter = await contract.getPendingBalance(signers.alice.address);

      // NO over-withdraw: alice gets ONLY the seller's 50/50 half — the free
      // base (stakedWei − reservedStakeWei == 0 here) + appeal-residual (0). The
      // pre-fix contract would additionally refund the whole shared base (cc+dt).
      expect(alicePendingAfter - alicePendingBefore).to.eq(costWei / 2n);

      // The shared base is NOT zeroed and carol's reservation survives intact —
      // `reservedStakeWei[0] ≤ stakedWei` holds across the fallback.
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(cc + dt);
      expect(await contract.reservedStakeWei(0)).to.eq(cc + dt);
      expect(await contract.reservedStakeWei(0)).to.be.lte(listing.stakedWei);

      // No underflow downstream: the trust read + a fresh floor-0 buy on the
      // same listing (re-seed the stale feed first — +72h > 6h staleness guard).
      expect(await contract.getTrustValue(0)).to.be.gte(0n);
      await priceFeed.updateAnswer(ETH_PRICE_IN_USD_8_DECIMALS);
      await contract.connect(dave).buyListing(0n, 0n, { value: costWei }); // escrow 2, no revert

      // No underflow on the sibling's buyer-wins settlement: carol's verdict
      // window closed with bob's +72h, so finalize now draws her coverage from
      // the SURVIVING base (SettlementLib.applyContingentSettlement freeBase /
      // drawableBase cap) without reverting, and releases her reservation.
      await contract.finalizeIfAppealWindowClosed(0);
      expect((await contract.listings(0)).stakedWei).to.eq(0n);
      expect(await contract.reservedStakeWei(0)).to.eq(0n);
    });
  });
});
