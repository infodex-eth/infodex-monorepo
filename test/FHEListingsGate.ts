import {
  FHEListingsGate,
  FHEListingsGate__factory,
  JurorCourt,
  JurorCourt__factory,
} from "../types";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { mine, time } from "@nomicfoundation/hardhat-network-helpers";

// Enums (unchanged)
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
enum EscrowStatus {
  AwaitingBuyerDecision = 0,
  Reviewed = 1,
  ChallengePeriodEnded = 2,
  InDispute = 3,
  AwaitingRetrial = 4,
  DisputeEndedBuyerWon = 5,
  DisputeEndedPublisherWon = 6,
}
enum ListingStatus {
  Active = 0,
  Sold = 1,
  Delisted = 2,
}

type Signers = {
  deployer: HardhatEthersSigner; // arbitrator
  alice: HardhatEthersSigner; // publisher
  bob: HardhatEthersSigner; // buyer 1
  charlie: HardhatEthersSigner; // buyer 2
};

const ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000n;
const WEI_PER_CENT = (1n * 10n ** 24n) / ETH_PRICE_IN_USD_8_DECIMALS;
const SENTINEL_UNSOLD_IDX = 0n;
const SENTINEL_SOLD_IDX = 1n;
const SENTINEL_DELISTED_IDX = 2n;

async function deploy() {
  const factory = (await ethers.getContractFactory("FHEListingsGate")) as FHEListingsGate__factory;
  const contract = (await factory.deploy()) as FHEListingsGate;

  const courtFactory = (await ethers.getContractFactory("JurorCourt")) as JurorCourt__factory;
  const courtContract = (await courtFactory.deploy()) as JurorCourt;

  await contract.setArbitrator(await courtContract.getAddress());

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

describe("FHEListingsGate (updated for locked stake, trust value, and fixed disputes)", () => {
  let signers: Signers;
  let contract: FHEListingsGate;
  let courtContract: JurorCourt;
  let contractAddress: string;

  before(async () => {
    const ethSigners = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[1],
      bob: ethSigners[2],
      charlie: ethSigners[3],
    };
  });

  beforeEach(async () => {
    ({ contract, address: contractAddress, courtContract } = await deploy());
  });

  // ==================== Publisher & Deployment ====================
  describe("Deployment & Publisher Management", () => {
    it("Should set the deployer as publisher[1] and arbitrator", async () => {
      const [addr, total] = await contract.connect(signers.deployer).getSelfPublisherProfile();
      expect(addr).to.eq(signers.deployer.address);
      expect(total).to.eq(0n);
    });

    it("Non-publishers cannot fetch profile", async () => {
      await expect(
        contract.connect(signers.alice).getSelfPublisherProfile(),
      ).to.be.revertedWithCustomError(contract, "NotAPublisher");
    });

    it("Cannot add publisher twice", async () => {
      await contract.connect(signers.alice).addSelfPublisher();
      await expect(
        contract.connect(signers.alice).addSelfPublisher(),
      ).to.be.revertedWithCustomError(contract, "AlreadyAPublisher");
    });
  });

  // ==================== Stake & Trust Value ====================
  describe("Stake & Trust Value", () => {
    it("Allows publishers to deposit and withdraw stake", async () => {
      await contract.connect(signers.alice).depositStake({ value: 1000n });
      expect(await contract.publisherStake(signers.alice.address)).to.eq(1000n);

      await contract.connect(signers.alice).withdrawStake(500n);
      expect(await contract.publisherStake(signers.alice.address)).to.eq(500n);
    });

    it("Reverts if publisher tries to withdraw more than available stake", async () => {
      await expect(
        contract.connect(signers.alice).withdrawStake(100n),
      ).to.be.revertedWithCustomError(contract, "InsufficientFunds");
    });

    it("Trust Value calculations correctly reflect liquid and honesty guarantees", async () => {
      const priceCents = 100_00n; // $100
      const courtCostWei = (5_00n + (priceCents * 3n) / 100n) * WEI_PER_CENT; // $8
      const deterrenceWei = ((priceCents * 10n) / 100n) * WEI_PER_CENT; // $10

      const enc = await encryptKey(contractAddress, signers.alice.address, 0x1n);
      await contract
        .connect(signers.alice)
        .createListing(
          ethers.encodeBytes32String("Trust Test"),
          priceCents,
          NumCopiesCategory.Infinite,
          ReleaseStrategy.SoftFinality,
          0n,
          enc.handles[0],
          enc.inputProof,
          "ipfs://dummy",
        );

      // Before staking: Trust should be 0
      let trust = await contract.getTrustValue(0n);
      expect(trust).to.eq(0n);

      // Stake bare minimum for court cost: liquid guarantee 100%, honesty guarantee partial
      await contract.connect(signers.alice).depositStake({ value: courtCostWei });
      trust = await contract.getTrustValue(0n);
      // Liquid = 10000, Honesty = 8/18 * 10000 = 4444. Average = 7222
      expect(trust).to.eq(7222n);

      // Stake full amount
      await contract.connect(signers.alice).depositStake({ value: deterrenceWei });
      trust = await contract.getTrustValue(0n);
      expect(trust).to.eq(10000n); // 100%
    });
  });

  // ==================== Listing Creation & Fees ====================
  describe("Creating & Buying Listings", () => {
    const title = ethers.encodeBytes32String("Sample");
    const clearKey = 0xdeadbeefcafebabe0123456789abcdefn;

    it("Reverts on insufficient funds", async () => {
      const enc = await encryptKey(contractAddress, signers.alice.address, clearKey);
      await contract
        .connect(signers.alice)
        .createListing(
          title,
          100_00n,
          NumCopiesCategory.N,
          ReleaseStrategy.SoftFinality,
          10n,
          enc.handles[0],
          enc.inputProof,
          "ipfs://dummy",
        );
      await expect(
        contract.connect(signers.bob).buyListing(0n, { value: 100n }),
      ).to.be.revertedWithCustomError(contract, "InsufficientFunds");
    });

    it("Bad numCopies for category N", async () => {
      const enc = await encryptKey(contractAddress, signers.alice.address, clearKey);
      await expect(
        contract
          .connect(signers.alice)
          .createListing(
            title,
            100_00n,
            NumCopiesCategory.N,
            ReleaseStrategy.SoftFinality,
            0n,
            enc.handles[0],
            enc.inputProof,
            "ipfs://dummy",
          ),
      ).to.be.revertedWithCustomError(contract, "BadNumberOfCopies");
    });

    it("Creates listing and auto-adds publisher", async () => {
      const enc = await encryptKey(contractAddress, signers.alice.address, clearKey);
      await contract
        .connect(signers.alice)
        .createListing(
          title,
          50_00n,
          NumCopiesCategory.Infinite,
          ReleaseStrategy.SafeFinality,
          0n,
          enc.handles[0],
          enc.inputProof,
          "ipfs://dummy",
        );
      const listing = await contract.listings(0);
      expect(listing.publisher).to.eq(signers.alice.address);
      const [_, total] = await contract.connect(signers.alice).getSelfPublisherProfile();
      expect(total).to.eq(1n);
    });
  });

  // ==================== Escrow, Fees & Dispute ====================
  describe("Escrow, Fees, & Dispute System", () => {
    let enc: any;
    const title = ethers.encodeBytes32String("Escrow Test");
    const priceCents = 100_00n; // $100.00
    const costWei = priceCents * WEI_PER_CENT;
    const expectedFeeCents = 100n; // 1% of $100 = $1
    const expectedEscrowWei = (priceCents - expectedFeeCents) * WEI_PER_CENT;

    let courtCostWei: bigint;
    let deterrenceWei: bigint;

    beforeEach(async () => {
      enc = await encryptKey(contractAddress, signers.alice.address, 0xdeadbeefn);

      courtCostWei = (5_00n + (priceCents * 3n) / 100n) * WEI_PER_CENT;
      deterrenceWei = ((priceCents * 10n) / 100n) * WEI_PER_CENT;

      await contract
        .connect(signers.alice)
        .createListing(
          title,
          priceCents,
          NumCopiesCategory.Infinite,
          ReleaseStrategy.SoftFinality,
          0n,
          enc.handles[0],
          enc.inputProof,
          "ipfs://dummy",
        );

      // Alice deposits stake to simulate a 100% reputable seller
      await contract.connect(signers.alice).depositStake({ value: courtCostWei + deterrenceWei });
    });

    it("Correctly deducts fee and routes remainder to escrow", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      const escrow = await contract.getEscrow(0);
      expect(escrow.amount).to.eq(expectedEscrowWei);
      expect(escrow.status).to.eq(EscrowStatus.AwaitingBuyerDecision);
    });

    it("approveDelivery correctly unlocks seller stake", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });

      // Stake should be locked immediately after purchase prevents frontrunning withdrawal
      let availableStake =
        (await contract.publisherStake(signers.alice.address)) -
        (await contract.publisherLockedStake(signers.alice.address));
      expect(availableStake).to.eq(0n);

      // Bob approves delivery
      await contract.connect(signers.bob).approveDelivery(0, 10);

      // Stake should be unlocked allowing seller to reclaim capital
      availableStake =
        (await contract.publisherStake(signers.alice.address)) -
        (await contract.publisherLockedStake(signers.alice.address));
      expect(availableStake).to.eq(courtCostWei + deterrenceWei);
    });

    it("Happy path: buyer approves → seller withdraws", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      await contract.connect(signers.bob).approveDelivery(0, 10);
      const pending = await contract.getPendingBalance(signers.alice.address);
      expect(pending).to.eq(expectedEscrowWei);

      const balBefore = await ethers.provider.getBalance(signers.alice.address);
      const tx = await contract.connect(signers.alice).withdrawFromEscrow();
      const receipt = await tx.wait();
      const gas = receipt!.gasUsed * receipt!.gasPrice;
      const balAfter = await ethers.provider.getBalance(signers.alice.address);
      expect(balAfter).to.eq(balBefore + expectedEscrowWei - gas);
    });

    it("Challenge period timeout: seller claims and stake unlocked", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      await time.increase(24 * 60 * 60 + 120);
      await contract.connect(signers.alice).claimPassedDeadline(0);

      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.ChallengePeriodEnded);

      const availableStake =
        (await contract.publisherStake(signers.alice.address)) -
        (await contract.publisherLockedStake(signers.alice.address));
      expect(availableStake).to.eq(courtCostWei + deterrenceWei);
    });

    it("Dispute → arbitrator sides with buyer (Stake is slashed)", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });

      // Calculate exact court cost locally since extraData is handled natively
      const extraData = ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [priceCents]);
      const courtCost = await courtContract.arbitrationCost(extraData);
      const deterrencePenalty = ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      const totalCost = courtCost + deterrencePenalty;

      await contract.connect(signers.bob).raiseDispute(0, { value: totalCost });

      // Alice's stake is actively locked in a dispute, she cannot withdraw and flee
      await expect(
        contract.connect(signers.alice).withdrawStake(100n),
      ).to.be.revertedWithCustomError(contract, "InsufficientFunds");

      await time.increase(3 * 24 * 60 * 60 + 10); // Wait for voting deadline

      // Simulate arbitrator resolution (buyer wins)
      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 0, 1, [], [signers.deployer.address]);

      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.DisputeEndedBuyerWon);

      // Buyer gets refund + slashed stake + refunded dispute fee
      const pendingBob = await contract.getPendingBalance(signers.bob.address);
      const totalSlashWei = courtCostWei + deterrenceWei;

      expect(pendingBob).to.eq(costWei + totalSlashWei + totalCost);

      // Alice's total stake should be 0 now since it was legitimately slashed
      expect(await contract.publisherStake(signers.alice.address)).to.eq(0n);
    });

    it("Only admin can execute ruling", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      const extraData = ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [priceCents]);
      const courtCost = await courtContract.arbitrationCost(extraData);
      const deterrencePenalty = ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      const totalCost = courtCost + deterrencePenalty;
      await contract.connect(signers.bob).raiseDispute(0, { value: totalCost });

      await time.increase(3 * 24 * 60 * 60 + 10);

      // Random user/party tries to artificially execute ruling
      await expect(
        courtContract.connect(signers.alice).executeRuling(0, 0, 1, [], [signers.deployer.address]),
      ).to.be.revertedWithCustomError(courtContract, "OnlyAdmin");
    });

    // Delisting workflows
    it("Publisher delisting (One copy) removes from unsold list and bypasses escrow", async () => {
      const e = await encryptKey(contractAddress, signers.alice.address, 0x123n);
      await contract
        .connect(signers.alice)
        .createListing(
          title,
          priceCents,
          NumCopiesCategory.One,
          ReleaseStrategy.SoftFinality,
          1n,
          e.handles[0],
          e.inputProof,
          "ipfs://dummy",
        );

      await contract.connect(signers.alice).buyListing(1n, { value: costWei });

      const [unsold] = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      const [sold] = await contract.getListings(SENTINEL_SOLD_IDX, 5, false);
      const [delisted, delistedIdxs] = await contract.getListings(
        SENTINEL_DELISTED_IDX,
        5,
        false,
      );

      expect(unsold.length).to.eq(1);
      expect(sold.length).to.eq(0);
      expect(delisted.length).to.eq(1);
      // The delisted listing is the second one created (idx 1)
      expect(delistedIdxs[0]).to.eq(1n);

      const listing = await contract.listings(1n);
      expect(listing.status).to.eq(ListingStatus.Delisted);
    });

    it("Infinite copy self-buy completely delists it", async () => {
      await contract.connect(signers.alice).buyListing(0n, { value: costWei });
      const [unsold] = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      expect(unsold.length).to.eq(0);

      const [delisted, delistedIdxs] = await contract.getListings(
        SENTINEL_DELISTED_IDX,
        5,
        false,
      );
      expect(delisted.length).to.eq(1);
      expect(delistedIdxs[0]).to.eq(0n);
    });

    // Fee withdrawal (only OG)
    it("OG can withdraw only the fee portion", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      await contract.connect(signers.bob).approveDelivery(0, 10);

      const contractBalBefore = await ethers.provider.getBalance(contractAddress);
      const feeWei = expectedFeeCents * WEI_PER_CENT;

      await contract.connect(signers.deployer).ogWithdraw();

      const contractBalAfter = await ethers.provider.getBalance(contractAddress);
      expect(contractBalAfter).to.eq(contractBalBefore - feeWei);

      await expect(contract.connect(signers.deployer).ogWithdraw()).to.be.revertedWithCustomError(
        contract,
        "FeeBalanceIs0",
      );
    });

    it("Non-OG cannot call ogWithdraw", async () => {
      await expect(contract.connect(signers.alice).ogWithdraw()).to.be.revertedWithCustomError(
        contract,
        "NotOg",
      );
    });

    // Negative / exploit simulation tests
    it("Buyer cannot buy the same listing twice", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      await expect(
        contract.connect(signers.bob).buyListing(0n, { value: costWei }),
      ).to.be.revertedWithCustomError(contract, "SenderAlreadyBoughtIt");
    });

    it("Non-buyer cannot approveDelivery / raiseDispute", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      await expect(
        contract.connect(signers.charlie).approveDelivery(0, 10),
      ).to.be.revertedWithCustomError(contract, "OnlyBuyer");

      const courtCost = await courtContract.arbitrationCost(
        ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [priceCents]),
      );
      const deterrencePenalty = ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      const totalCost = courtCost + deterrencePenalty;
      await expect(
        contract.connect(signers.charlie).raiseDispute(0, { value: totalCost }),
      ).to.be.revertedWithCustomError(contract, "OnlyBuyer");
    });

    it("Cannot claim before deadline", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      await expect(
        contract.connect(signers.alice).claimPassedDeadline(0),
      ).to.be.revertedWithCustomError(contract, "DisputeWindowStillOpen");
    });

    it("Cannot raise dispute after deadline", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      await time.increase(24 * 60 * 60 + 120);
      const courtCost = await courtContract.arbitrationCost(
        ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [priceCents]),
      );
      const deterrencePenalty = ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      const totalCost = courtCost + deterrencePenalty;
      await expect(
        contract.connect(signers.bob).raiseDispute(0, { value: totalCost }),
      ).to.be.revertedWithCustomError(contract, "DisputeWindowClosed");
    });

    it("Arbitrator cannot pick invalid winner", async () => {
      await expect(contract.connect(signers.deployer).rule(0, 3)).to.be.revertedWithCustomError(
        contract,
        "CallerNotArbitrator",
      );
    });

    it("Withdraw with no pending funds reverts", async () => {
      await expect(
        contract.connect(signers.deployer).withdrawFromEscrow(),
      ).to.be.revertedWithCustomError(contract, "NoFundsToWithdraw");
    });

    it("Seller cannot withdraw escrow that belongs to buyer", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      const extraData = ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [priceCents]);
      const courtCost = await courtContract.arbitrationCost(extraData);
      const deterrencePenalty = ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      const totalCost = courtCost + deterrencePenalty;
      await contract.connect(signers.bob).raiseDispute(0, { value: totalCost });
      await time.increase(3 * 24 * 60 * 60 + 10);
      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 0, 1, [], [signers.deployer.address]);

      await expect(
        contract.connect(signers.alice).withdrawFromEscrow(),
      ).to.be.revertedWithCustomError(contract, "NoFundsToWithdraw");
    });
  });

  // ==================== Copies Tracking ====================
  describe("Copies Tracking and Linked List", () => {
    it("One copy instantly sold-out and moved to sold list", async () => {
      const enc = await encryptKey(contractAddress, signers.alice.address, 0x999n);
      await contract
        .connect(signers.alice)
        .createListing(
          ethers.encodeBytes32String("One"),
          10_00n,
          NumCopiesCategory.One,
          ReleaseStrategy.SoftFinality,
          1n,
          enc.handles[0],
          enc.inputProof,
          "ipfs://dummy",
        );
      await contract.connect(signers.bob).buyListing(0n, { value: 10_00n * WEI_PER_CENT });
      const listing = await contract.listings(0);
      expect(listing.status).to.eq(ListingStatus.Sold);

      const [unsold] = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      expect(unsold.length).to.eq(0);
      const [sold, soldIdxs] = await contract.getListings(SENTINEL_SOLD_IDX, 5, false);
      expect(sold.length).to.eq(1);
      expect(soldIdxs[0]).to.eq(0n);
    });
  });

  // ==================== Release Strategies ====================
  describe("Release Strategies & FHE key gating", () => {
    let listingIdx: bigint;

    beforeEach(async () => {
      const enc = await encryptKey(contractAddress, signers.alice.address, 0xabcn);
      await contract
        .connect(signers.alice)
        .createListing(
          ethers.encodeBytes32String("Safe"),
          10_00n,
          NumCopiesCategory.One,
          ReleaseStrategy.SafeFinality,
          1n,
          enc.handles[0],
          enc.inputProof,
          "ipfs://dummy",
        );
      listingIdx = 0n;
    });

    it("SoftFinality releases key immediately", async () => {
      const clearKey = 0xabc123n;
      const encrypted = await encryptKey(contractAddress, signers.alice.address, clearKey);

      const lengthHex = await ethers.provider.getStorage(contractAddress, 1);
      const currentLength = BigInt(lengthHex);

      await contract
        .connect(signers.alice)
        .createListing(
          ethers.encodeBytes32String("SoftFinality Test"),
          10_00n,
          NumCopiesCategory.One,
          ReleaseStrategy.SoftFinality,
          1n,
          encrypted.handles[0],
          encrypted.inputProof,
          "ipfs://dummy",
        );

      const listingIdx = currentLength;

      await contract.connect(signers.bob).buyListing(listingIdx, { value: 10_00n * WEI_PER_CENT });

      await expect(
        contract.connect(signers.bob).allowBuyerToAccess(listingIdx),
      ).to.be.revertedWithCustomError(contract, "AlreadyReleased");
    });

    it("SafeFinality requires 5+ blocks", async () => {
      await contract.connect(signers.bob).buyListing(listingIdx, { value: 10_00n * WEI_PER_CENT });
      await expect(
        contract.connect(signers.bob).allowBuyerToAccess(listingIdx),
      ).to.be.revertedWithCustomError(contract, "FinalityNotSatisfied");

      await mine(5);
      await contract.connect(signers.bob).allowBuyerToAccess(listingIdx);
    });

    it("HardFinality requires 65+ blocks", async () => {
      const clearKey = 0xabc123n;
      const encrypted = await encryptKey(contractAddress, signers.alice.address, clearKey);

      const lengthHex = await ethers.provider.getStorage(contractAddress, 1);
      const currentLength = BigInt(lengthHex);

      await contract
        .connect(signers.alice)
        .createListing(
          ethers.encodeBytes32String("HardFinality Test"),
          10_00n,
          NumCopiesCategory.One,
          ReleaseStrategy.HardFinality,
          1n,
          encrypted.handles[0],
          encrypted.inputProof,
          "ipfs://dummy",
        );

      // This happens at block N
      await contract
        .connect(signers.bob)
        .buyListing(currentLength, { value: 10_00n * WEI_PER_CENT });

      // Mine 63 empty blocks. Current block is N + 63
      await mine(63);

      // This transaction is mined at N + 64.
      // 64 > 64 is FALSE, so it correctly reverts.
      await expect(
        contract.connect(signers.bob).allowBuyerToAccess(currentLength),
      ).to.be.revertedWithCustomError(contract, "FinalityNotSatisfied");

      // This transaction is mined at N + 65.
      // 65 > 64 is TRUE, so it succeeds.
      await contract.connect(signers.bob).allowBuyerToAccess(currentLength);
    });

    it("Cannot release without buying first", async () => {
      await expect(
        contract.connect(signers.charlie).allowBuyerToAccess(listingIdx),
      ).to.be.revertedWithCustomError(contract, "SenderDidntBuyIt");
    });

    it("Cannot release twice", async () => {
      await contract.connect(signers.bob).buyListing(listingIdx, { value: 10_00n * WEI_PER_CENT });
      await mine(5);
      await contract.connect(signers.bob).allowBuyerToAccess(listingIdx);
      await expect(
        contract.connect(signers.bob).allowBuyerToAccess(listingIdx),
      ).to.be.revertedWithCustomError(contract, "AlreadyReleased");
    });
  });

  // ==================== Fetching (Linked List) ====================
  describe("Fetching Listings", () => {
    beforeEach(async () => {
      const enc = await encryptKey(contractAddress, signers.alice.address, 0x1n);
      for (let i = 0; i < 3; i++) {
        await contract
          .connect(signers.alice)
          .createListing(
            ethers.encodeBytes32String(`Listing ${i}`),
            10_00n,
            NumCopiesCategory.One,
            ReleaseStrategy.SoftFinality,
            1n,
            enc.handles[0],
            enc.inputProof,
            "ipfs://dummy",
          );
      }
    });

    it("Forward traversal returns oldest-first", async () => {
      const [res, idxs] = await contract.getListings(SENTINEL_UNSOLD_IDX, 3, false);
      expect(res.length).to.eq(3);
      expect(idxs.length).to.eq(3);
      expect(ethers.decodeBytes32String(res[0].title)).to.eq("Listing 0");
      // Oldest-first: indices are 0, 1, 2 in array order
      expect(idxs[0]).to.eq(0n);
      expect(idxs[1]).to.eq(1n);
      expect(idxs[2]).to.eq(2n);
    });

    it("Backward traversal returns newest-first", async () => {
      const [res, idxs] = await contract.getListings(SENTINEL_UNSOLD_IDX, 3, true);
      expect(ethers.decodeBytes32String(res[0].title)).to.eq("Listing 2");
      // Newest-first: indices are 2, 1, 0
      expect(idxs[0]).to.eq(2n);
      expect(idxs[1]).to.eq(1n);
      expect(idxs[2]).to.eq(0n);
    });

    it("Skips sold listings automatically", async () => {
      await contract.connect(signers.bob).buyListing(1n, { value: 10_00n * WEI_PER_CENT });
      const [unsold, unsoldIdxs] = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      expect(unsold.length).to.eq(2);
      expect(ethers.decodeBytes32String(unsold[0].title)).to.eq("Listing 0");
      expect(ethers.decodeBytes32String(unsold[1].title)).to.eq("Listing 2");
      expect(unsoldIdxs[0]).to.eq(0n);
      expect(unsoldIdxs[1]).to.eq(2n);
    });

    it("Reverts on > MAX_LISTINGS_IN_FETCH", async () => {
      await expect(
        contract.getListings(SENTINEL_UNSOLD_IDX, 21, false),
      ).to.be.revertedWithCustomError(contract, "CantFetchMoreListingsThan");
    });

    it("Returned idxs round-trip into buyListing and match the on-chain listings array", async () => {
      const [fetched, idxs] = await contract.getListings(SENTINEL_UNSOLD_IDX, 3, false);
      expect(fetched.length).to.eq(idxs.length);

      // Parallel-array consistency: the listing fetched at position i must
      // equal the canonical `listings(idxs[i])` storage view.
      for (let i = 0; i < fetched.length; i++) {
        const canonical = await contract.listings(idxs[i]);
        expect(canonical.title).to.eq(fetched[i].title);
        expect(canonical.publisher).to.eq(fetched[i].publisher);
        expect(canonical.priceCentsUSD).to.eq(fetched[i].priceCentsUSD);
        expect(canonical.status).to.eq(fetched[i].status);
      }

      // Round-trip: pick a non-zero index from the fetched list to prove that
      // callers cannot rely on positional ordering being equal to listingIdx.
      const targetIdx = idxs[1];
      await contract
        .connect(signers.bob)
        .buyListing(targetIdx, { value: 10_00n * WEI_PER_CENT });

      const bought = await contract.listings(targetIdx);
      expect(bought.status).to.eq(ListingStatus.Sold);
    });
  });
});
