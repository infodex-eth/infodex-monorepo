import {
  BurnerProxy,
  BurnerProxyFactory,
  BurnerRegistry,
  FHEListingsGate,
  JurorCourt,
  JurorCourt__factory,
} from "../types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers } from "hardhat";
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
import { fhevm } from "hardhat";

// Enums
enum NumCopiesCategory {
  One = 0,
  N = 1,
  Infinite = 2,
}
enum ReleaseStrategy {
  SoftFinality = 0,
  SafeFinality = 1,
  HardFinality = 2,
}
// SR4: court-tier picker on raiseDispute. v1 fast-lane is `Small` only.
enum CourtTier {
  Small = 0,
  Medium = 1,
  Large = 2,
}

type Signers = {
  deployer: HardhatEthersSigner; // arbitrator / OG / SR4 admin voter
  alice: HardhatEthersSigner; // publisher (wallet)
  bob: HardhatEthersSigner; // primary buyer
  aliceBurner: HardhatEthersSigner; // alice's M4 burner EOA
  ai1: HardhatEthersSigner; // SR4 fast-lane voter slot 1
  ai2: HardhatEthersSigner; // SR4 fast-lane voter slot 2
  // M16.0: burner EOAs routing the three v1 jurors' encrypted ballots.
  adminBurner: HardhatEthersSigner;
  ai1Burner: HardhatEthersSigner;
  ai2Burner: HardhatEthersSigner;
};

const ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000n;
const WEI_PER_CENT = (1n * 10n ** 24n) / ETH_PRICE_IN_USD_8_DECIMALS;
const BASE_COURT_COST_WEI = 25n * 10n ** 14n; // 0.0025 ether (SR1)

function courtCostWeiFor(priceCents: bigint): bigint {
  return BASE_COURT_COST_WEI + ((priceCents * 3n) / 100n) * WEI_PER_CENT;
}
function deterrenceWeiFor(priceCents: bigint): bigint {
  return ((priceCents * 10n) / 100n) * WEI_PER_CENT;
}

async function deploy(deployer: HardhatEthersSigner) {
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
  };
}

async function encryptKey(contractAddress: string, signerAddress: string, clearKey: bigint) {
  return fhevm.createEncryptedInput(contractAddress, signerAddress).add128(clearKey).encrypt();
}

describe("JurorCourt & Escrow Integration (Economics & Slashing) — SR1 per-listing stake", () => {
  let signers: Signers;
  let contract: FHEListingsGate;
  let courtContract: JurorCourt;
  let contractAddress: string;
  let courtAddress: string;
  let voters: CourtVoters;

  let registry: BurnerRegistry;
  let factory: BurnerProxyFactory;
  let aliceProxy: BurnerProxy;
  let aliceProxyAddr: string;

  before(async () => {
    const ethSigners = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[1],
      bob: ethSigners[2],
      // Burner index 15 — past Burner.ts (10..14) and past the buyer indices
      // used by the scenarios below (3..13).
      aliceBurner: ethSigners[15],
      // SR4 voter slots — past aliceBurner (15) and buyer range.
      ai1: ethSigners[17],
      ai2: ethSigners[18],
      // M16.0 juror burner EOAs — the only free slots left (14/16/19); this
      // file's per-test registry makes the Burner.ts 10..14 convention moot.
      adminBurner: ethSigners[14],
      ai1Burner: ethSigners[16],
      ai2Burner: ethSigners[19],
    };
  });

  beforeEach(async () => {
    ({
      contract,
      address: contractAddress,
      courtContract,
      courtAddress,
    } = await deploy(signers.deployer));
    ({ registry, factory } = await deployBurnerStack(signers.deployer));
    await wireBurnerRegistry(signers.deployer, registry, contract, courtContract);
    await wireBurnerProxyFactory(signers.deployer, factory, contract, courtContract);
    // M16.0: wire the v1 fast-lane AI voters + stand up the three juror burner
    // proxies so disputes finalize via the real encrypted-ballot + public-
    // decryption path (admin is the deployer).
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
  });

  /// Helper to build the M4 args tuple. Encrypts against `aliceProxyAddr`
  /// because that's the `msg.sender` of `createListing` after batching
  /// through the proxy.
  async function makeArgs(opts: {
    title: string;
    priceCentsUSD: bigint;
    copies: NumCopiesCategory;
    releaseStrategy: ReleaseStrategy;
    numCopies: bigint;
    clearKey: bigint;
    metaEvidenceURI?: string;
  }): Promise<CreateListingArgs> {
    const enc = await encryptKey(contractAddress, aliceProxyAddr, opts.clearKey);
    return [
      opts.title,
      opts.priceCentsUSD,
      opts.copies,
      opts.releaseStrategy,
      opts.numCopies,
      enc.handles[0] as unknown as string,
      enc.inputProof as unknown as string,
      TEST_IV,
      TEST_MANIFEST_ID,
      opts.metaEvidenceURI ?? "ipfs://dummy",
    ];
  }

  describe("Trust Value Scenarios", () => {
    const priceCents = 100_00n; // $100

    it("Scenario 1: New Honest Publisher (100% Trust) — full stake at create time", async () => {
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Item"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0x123n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });

      const trustValue = await contract.getTrustValue(0);
      expect(trustValue).to.eq(10000n);
    });

    it("Scenario 2 (M-REP): Veteran Publisher — reputation alone can NO LONGER hit 100% once the backing stake is reclaimed", async () => {
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const ethSigners = await ethers.getSigners();

      // Listing 0 — fully staked, all sales settle honestly to build R_n.
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Item"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0x123n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });

      const costWei = priceCents * WEI_PER_CENT;
      for (let i = 0; i < 10; i++) {
        const buyer = ethSigners[3 + i];
        // M22.3 (M6): reputation now credits the buy-time reservedCoverageWei,
        // so demand the full cap (cc + dt) to keep R_n accruing as before. Each
        // approveDelivery releases the reservation before the next buy, so all
        // 10 sequential buys fit under listing 0's single cc+dt stake.
        await contract.connect(buyer).buyListing(0n, cc + dt, { value: costWei });
        await contract.connect(buyer).approveDelivery(i, 10);
      }

      // R_n accrual: 10 * capWei = 10 * (cc + dt) per game-theory.md.
      // Publisher-level reputation now far exceeds courtCost on a fresh listing.
      const args2 = await makeArgs({
        title: ethers.encodeBytes32String("Item2"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0x124n,
      });
      // Listing 1 staked at cc → liquidGuarantee already 100%. While listing 0
      // is still staked (cc+dt), publisherLockedStakeWei = (cc+dt)+cc easily
      // backs R_n, so honesty saturates and trust reads a full 100% — the
      // pre-reclaim baseline.
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args2, {
        value: cc,
      });
      const trustBeforeReclaim = await contract.getTrustValue(1);
      expect(trustBeforeReclaim).to.eq(10000n);

      // M22.4 (M-REP / H1): the veteran now RECLAIMS the stake backing the
      // reputation — delists listing 0 (refunds cc+dt to the proxy). With no
      // live escrows the delist succeeds, and publisherLockedStakeWei collapses
      // to just listing 1's cc. getTrustValue caps the displayed reputation at
      // min(R_n, cc), so the honesty term can no longer saturate: trust drops
      // BELOW 100%. (Pre-M-REP this still read 10000 — the H1/H4 overstatement.)
      const delistData = contract.interface.encodeFunctionData("delistListing", [0n]);
      await aliceProxy
        .connect(signers.aliceBurner)
        .executeBatch([{ to: await contract.getAddress(), value: 0n, data: delistData }]);

      // publisherLockedStakeWei now == listing 1's stake only.
      expect(await contract.publisherLockedStakeWei(signers.alice.address)).to.eq(cc);

      // freeStake(1) = cc, rn capped to cc ⇒ honesty = (cc+cc)/(cc+dt) < 100%.
      const cappedRn = cc; // R_n = 10*(cc+dt) >> cc, so the cap binds to cc
      let honesty = ((cc + cappedRn) * 10000n) / (cc + dt);
      if (honesty > 10000n) honesty = 10000n;
      const expectedTrust = 10000n / 2n + honesty / 2n;

      const trustAfterReclaim = await contract.getTrustValue(1);
      expect(trustAfterReclaim).to.eq(expectedTrust);
      // The sign-flip, by design: reputation alone no longer reaches 100%.
      expect(trustAfterReclaim).to.be.lessThan(10000n);
      expect(trustAfterReclaim).to.be.lessThan(trustBeforeReclaim);
    });

    it("Scenario 3: Reputation alone (50% Trust on a zero-stake listing)", async () => {
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const ethSigners = await ethers.getSigners();

      // First create the no-stake listing 0 that we'll measure.
      const args0 = await makeArgs({
        title: ethers.encodeBytes32String("Item"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0x123n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args0);

      // Now post 10 honestly settled listings (each fully staked) to build
      // R_n. Subsequent listing indices: 1..10.
      for (let i = 1; i <= 10; i++) {
        const args = await makeArgs({
          title: ethers.encodeBytes32String("Item " + i),
          priceCentsUSD: 1000_00n,
          copies: NumCopiesCategory.Infinite,
          releaseStrategy: ReleaseStrategy.SoftFinality,
          numCopies: 0n,
          clearKey: 0x123n + BigInt(i),
        });
        const ccI = courtCostWeiFor(1000_00n);
        const dtI = deterrenceWeiFor(1000_00n);
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: ccI + dtI,
        });

        const buyer = ethSigners[3 + i];
        // M22.3 (M6): demand the full per-listing cap so the honest sale credits
        // reputation (reservedCoverageWei) as the pre-M-COVER live cap did.
        await contract
          .connect(buyer)
          .buyListing(BigInt(i), ccI + dtI, { value: 1000_00n * WEI_PER_CENT });
        await contract.connect(buyer).approveDelivery(i - 1, 10);
      }

      // Listing 0: stake = 0, liquidGuarantee = 0. R_n caps honestyGuarantee
      // at 10000, so trust = 0 / 2 + 10000 / 2 = 5000.
      const trustValue = await contract.getTrustValue(0);
      expect(trustValue).to.eq(5000n);
    });

    it("Scenario 4: Cautious New Publisher — partial stake produces partial Trust", async () => {
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);

      const args = await makeArgs({
        title: ethers.encodeBytes32String("Item"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0x123n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc, // stake covers courtCost but not deterrence
      });

      // Liquid 100%, honesty = cc / (cc + dt).
      const honesty = (cc * 10000n) / (cc + dt);
      const trustValue = await contract.getTrustValue(0);
      expect(trustValue).to.eq(10000n / 2n + honesty / 2n);
    });
  });

  describe("Dispute Workflows", () => {
    const priceCents = 100_00n;
    const costWei = priceCents * WEI_PER_CENT;
    let courtCostWei: bigint;
    let deterrenceWei: bigint;

    beforeEach(async () => {
      courtCostWei = courtCostWeiFor(priceCents);
      deterrenceWei = deterrenceWeiFor(priceCents);
    });

    it("Workflow: Buyer Wins (Fully Collateralized)", async () => {
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Item"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0x123n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: courtCostWei + deterrenceWei,
      });

      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });

      const totalCost = courtCostWei + deterrenceWei;
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: totalCost });

      // M16.0: admin + ai1 cast buyer ballots; window closes; anyone finalizes.
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 2n, ai1: 2n },
        signers.deployer,
      );

      // SR5: majority verdict holds in `AwaitingFinalization` for 24h. The
      // appeal window must close before settlement applies.
      await time.increase(24 * 60 * 60 + 10);
      await contract.finalizeIfAppealWindowClosed(0);

      // Fully-staked buyer-wins: full dispute refund (cc + dt) + escrow refund.
      const pendingBuyer = await contract.getPendingBalance(signers.bob.address);
      expect(pendingBuyer).to.eq(costWei + courtCostWei + deterrenceWei);

      // Publisher's stake fully drained (cc to jurors + dt to platform).
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(0n);

      // M21.1: spot-check the new on-chain getters along this end-to-end path.
      // bob's single purchase is escrow 0; the dispute is disputeId 0
      // (escrowDispute +1 = 1); round 0 buyer-win records roundRuling +1 = 3.
      expect(await contract.getBuyerPurchaseCount(signers.bob.address)).to.eq(1n);
      expect(Array.from(await contract.getBuyerEscrows(signers.bob.address, 0, 10))).to.deep.equal([
        0n,
      ]);
      expect(await contract.buyerListingEscrowIdPlusOne(0n, signers.bob.address)).to.eq(1n);
      expect(await contract.escrowDispute(0)).to.eq(1n);
      expect(await courtContract.roundRuling(0, 0)).to.eq(3n);
    });

    it("Workflow: Buyer Wins (Under-collateralized / Griefing) — stake = 0", async () => {
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Item"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0x123n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      const totalCost = courtCostWei + deterrenceWei;
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: totalCost });

      // M16.0: admin + ai1 cast buyer ballots; window closes; anyone finalizes.
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 2n, ai1: 2n },
        signers.deployer,
      );

      // SR5 appeal window.
      await time.increase(24 * 60 * 60 + 10);
      await contract.finalizeIfAppealWindowClosed(0);

      // Under-staked (stake=0): buyer absorbs the entire courtCost gap;
      // refund = deterrenceWei only (plus escrow.amount).
      const pendingBuyer = await contract.getPendingBalance(signers.bob.address);
      expect(pendingBuyer).to.eq(costWei + deterrenceWei);

      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(0n);
    });

    it("Workflow: Seller Wins (Reputation Growth)", async () => {
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Item"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0x123n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: courtCostWei,
      });

      // M22.3 (M6): stake = cc only, so the per-escrow cap = min(cc, cc+dt) = cc.
      // Demand it as coverage so the seller-wins settlement credits R_n = cc.
      await contract.connect(signers.bob).buyListing(0n, courtCostWei, { value: costWei });
      const totalCost = courtCostWei + deterrenceWei;
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: totalCost });

      // M16.0: admin + ai1 cast seller ballots; window closes; anyone finalizes.
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 1n, ai1: 1n },
        signers.deployer,
      );

      // SR5 appeal window.
      await time.increase(24 * 60 * 60 + 10);
      await contract.finalizeIfAppealWindowClosed(0);

      // Seller wins: escrow.amount credited to publisher (no fee deduction
      // under SR1). Buyer's dispute fee is forfeit (cc to jurors, dt to
      // platform); no party-to-party transfer.
      const pendingSeller = await contract.getPendingBalance(signers.alice.address);
      expect(pendingSeller).to.eq(costWei);

      // Reputation incremented by capWei = min(stake, cc + dt) = cc (since
      // stake = cc < cc + dt). honestyGuarantee picks this up.
      const trustValue = await contract.getTrustValue(0);
      const honesty = ((courtCostWei + courtCostWei) * 10000n) / (courtCostWei + deterrenceWei);
      const cappedHonesty = honesty > 10000n ? 10000n : honesty;
      // liquid = (cc * 10000) / cc = 10000 (capped) → liquid/2 = 5000.
      const expected = 10000n / 2n + cappedHonesty / 2n;
      expect(trustValue).to.eq(expected);
    });

    it("Workflow: Reputation Damage Multiplier — single buyer-wins crashes trust", async () => {
      const ethSigners = await ethers.getSigners();
      const localCostWei = priceCents * WEI_PER_CENT;
      // Build R_n via 10 honest listings/sales (fully staked).
      for (let i = 0; i < 10; i++) {
        const args = await makeArgs({
          title: ethers.encodeBytes32String("Item " + i),
          priceCentsUSD: priceCents,
          copies: NumCopiesCategory.Infinite,
          releaseStrategy: ReleaseStrategy.SoftFinality,
          numCopies: 0n,
          clearKey: 0x123n + BigInt(i),
        });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: courtCostWei + deterrenceWei,
        });

        const buyer = ethSigners[3 + i];
        // M22.3 (M6): demand full coverage so each honest sale builds R_n.
        await contract
          .connect(buyer)
          .buyListing(BigInt(i), courtCostWei + deterrenceWei, { value: localCostWei });
        await contract.connect(buyer).approveDelivery(i, 10);
      }

      // New listing 10 — measured.
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Measured"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0xdeadn,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: courtCostWei + deterrenceWei,
      });
      const trustValueBefore = await contract.getTrustValue(10);
      expect(trustValueBefore).to.eq(10000n);

      // M22.3 (M6): demand full coverage so the buyer-wins loss credits
      // stakeOnLoss += cc+dt — the damage that collapses R_n to 0.
      await contract
        .connect(signers.bob)
        .buyListing(10n, courtCostWei + deterrenceWei, { value: localCostWei });
      const totalCost = courtCostWei + deterrenceWei;
      await contract
        .connect(signers.bob)
        .raiseDispute(10, CourtTier.Small, "ar://evidence", { value: totalCost });

      // M16.0: admin + ai1 cast buyer ballots; window closes; anyone finalizes.
      // Escrow/listing index is 10 but this is the first dispute → disputeId 0.
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 2n, ai1: 2n },
        signers.deployer,
      );

      // SR5 appeal window.
      await time.increase(24 * 60 * 60 + 10);
      await contract.finalizeIfAppealWindowClosed(10);

      // After buyer-wins on listing 10, listing 10's stake is fully drained.
      // R_n damage: stakeOnLoss += capWei = cc + dt. Reputation formula:
      //   rn = max(0, stakeOnSuccess - 10 * stakeOnLoss)
      // 10 successes (each capWei = cc + dt) → stakeOnSuccess = 10*(cc+dt).
      // 1 loss with capWei = cc + dt → 10 * (cc+dt). rn collapses to 0.
      // stake also = 0 → liquid = 0. trust = 0.
      const trustValueAfter = await contract.getTrustValue(10);
      expect(trustValueAfter).to.eq(0n);
    });
  });
});
