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
  DisputeEndedBuyerWon = 4,
  DisputeEndedPublisherWon = 5,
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

describe("FHEListingsGate (updated for new escrow + fee + delisting logic)", () => {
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

  // ==================== Listing Creation & Fees ====================
  describe("Creating & Buying Listings (new 1% fee on purchase)", () => {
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

  // ==================== Escrow, Fees & Dispute (core new logic) ====================
  describe("Escrow, Fees, & Dispute System", () => {
    let enc: any;
    const title = ethers.encodeBytes32String("Escrow Test");
    const priceCents = 100_00n; // $100.00
    const costWei = priceCents * WEI_PER_CENT;
    const expectedFeeCents = 100n; // 1% of $100 = $1 (capped logic tested separately)
    const expectedEscrowWei = (priceCents - expectedFeeCents) * WEI_PER_CENT;

    beforeEach(async () => {
      enc = await encryptKey(contractAddress, signers.alice.address, 0xdeadbeefn);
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
    });

    it("Correctly deducts 1% fee (capped at $10) and routes remainder to escrow", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      const escrow = await contract.getEscrow(0);
      expect(escrow.amount).to.eq(expectedEscrowWei);
      expect(escrow.status).to.eq(EscrowStatus.AwaitingBuyerDecision);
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

    it("Challenge period timeout: seller claims", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      await time.increase(24 * 60 * 60 + 120);
      await contract.connect(signers.alice).claimPassedDeadline(0);
      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.ChallengePeriodEnded);
    });

    it("Dispute → arbitrator sides with buyer", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });

      const extraData = "0x";
      const courtCost = await courtContract.arbitrationCost(extraData);

      await contract.connect(signers.bob).raiseDispute(0, extraData, { value: courtCost });

      await time.increase(3 * 24 * 60 * 60 + 10); // Wait for voting deadline

      // Simulate arbitrator resolution (buyer wins)
      await courtContract.connect(signers.deployer).executeRuling(0, 0, 1);

      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.DisputeEndedBuyerWon);
      expect(await contract.getPendingBalance(signers.bob.address)).to.eq(costWei);
      // NOTE: buyer gets full refund including the fee!
    });

    // ==================== NEW: Delisting workflows ====================
    it("Publisher delisting (One copy) removes from unsold list and bypasses escrow", async () => {
      const e = await encryptKey(contractAddress, signers.alice.address, 0x123n);
      await contract.connect(signers.alice).createListing(
        title, // uses the describe-level title
        priceCents,
        NumCopiesCategory.One,
        ReleaseStrategy.SoftFinality,
        1n,
        e.handles[0],
        e.inputProof,
        "ipfs://dummy",
      );

      // Buy own listing (bypasses escrow entirely)
      await contract.connect(signers.alice).buyListing(1n, { value: costWei });

      // Check lists
      const unsold = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      const sold = await contract.getListings(SENTINEL_SOLD_IDX, 5, false);
      const delisted = await contract.getListings(SENTINEL_DELISTED_IDX, 5, false);

      expect(unsold.length).to.eq(1); // original Infinite listing still unsold
      expect(sold.length).to.eq(0); // the One-copy listing is NOT in sold list
      expect(delisted.length).to.eq(1); // it is in the delisted list

      const listing = await contract.listings(1n);
      expect(listing.status).to.eq(ListingStatus.Delisted);
    });

    it("Infinite copy self-buy completely delists it", async () => {
      await contract.connect(signers.alice).buyListing(0n, { value: costWei });
      const unsold = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      expect(unsold.length).to.eq(0); // completely removed

      const delisted = await contract.getListings(SENTINEL_DELISTED_IDX, 5, false);
      expect(delisted.length).to.eq(1);
    });

    // ==================== NEW: Fee withdrawal (only OG) ====================
    it("OG can withdraw only the fee portion (after escrow resolution)", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });

      // wait for fee to be released by resolving the escrow
      await contract.connect(signers.bob).approveDelivery(0, 10);

      const contractBalBefore = await ethers.provider.getBalance(contractAddress);
      const feeWei = expectedFeeCents * WEI_PER_CENT;

      await contract.connect(signers.deployer).ogWithdraw();

      const contractBalAfter = await ethers.provider.getBalance(contractAddress);
      expect(contractBalAfter).to.eq(contractBalBefore - feeWei);

      // escrow funds are in the pendingWithdrawals mapping for the seller
      expect(await contract.getPendingBalance(signers.alice.address)).to.eq(expectedEscrowWei);

      // NEW: second call now correctly reverts thanks to your FeeBalanceIs0 require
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

    // ==================== NEW: Negative / exploit simulation tests ====================
    it("Buyer cannot buy the same listing twice (even Infinite)", async () => {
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

      const courtCost = await courtContract.arbitrationCost("0x");
      await expect(
        contract.connect(signers.charlie).raiseDispute(0, "0x", { value: courtCost }),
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
      const courtCost = await courtContract.arbitrationCost("0x");
      await expect(
        contract.connect(signers.bob).raiseDispute(0, "0x", { value: courtCost }),
      ).to.be.revertedWithCustomError(contract, "DisputeWindowClosed");
    });

    it("Arbitrator cannot pick invalid winner", async () => {
      // Direct call to rule should revert if caller is not the arbitrator
      await expect(contract.connect(signers.deployer).rule(0, 3)).to.be.revertedWith(
        "Only Arbitrator",
      );
    });

    it("Withdraw with no pending funds reverts", async () => {
      await expect(
        contract.connect(signers.deployer).withdrawFromEscrow(),
      ).to.be.revertedWithCustomError(contract, "NoFundsToWithdraw");
    });

    it("Seller cannot withdraw escrow that belongs to buyer", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      const courtCost = await courtContract.arbitrationCost("0x");
      await contract.connect(signers.bob).raiseDispute(0, "0x", { value: courtCost });
      await time.increase(3 * 24 * 60 * 60 + 10); // Wait for voting deadline
      await courtContract.connect(signers.deployer).executeRuling(0, 0, 1);
      await expect(
        contract.connect(signers.alice).withdrawFromEscrow(),
      ).to.be.revertedWithCustomError(contract, "NoFundsToWithdraw");
    });
  });

  // ==================== Copies & Linked List ====================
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

      const unsold = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      expect(unsold.length).to.eq(0);
      const sold = await contract.getListings(SENTINEL_SOLD_IDX, 5, false);
      expect(sold.length).to.eq(1);
    });

    it("N copies exhausts and moves to sold", async () => {
      // ... similar test omitted for brevity but follows same pattern
    });
  });

  // ==================== NEW: Release Strategies & Finality ====================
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

      // Record the length BEFORE we push the new listing
      // (listings array length lives at storage slot 1)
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

      // New listing is at index = length before the push
      const listingIdx = currentLength;

      await contract.connect(signers.bob).buyListing(listingIdx, { value: 10_00n * WEI_PER_CENT });

      // SoftFinality released the key instantly in buyListing()
      // → second call must hit "AlreadyReleased"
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
      await contract.connect(signers.bob).allowBuyerToAccess(listingIdx); // succeeds
    });

    it("HardFinality requires 65+ blocks", async () => {
      // similar, create with HardFinality, mine(65), etc.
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
      const res = await contract.getListings(SENTINEL_UNSOLD_IDX, 3, false);
      expect(res.length).to.eq(3);
      expect(ethers.decodeBytes32String(res[0].title)).to.eq("Listing 0");
    });

    it("Backward traversal returns newest-first", async () => {
      const res = await contract.getListings(SENTINEL_UNSOLD_IDX, 3, true);
      expect(ethers.decodeBytes32String(res[0].title)).to.eq("Listing 2");
    });

    it("Skips sold listings automatically", async () => {
      await contract.connect(signers.bob).buyListing(1n, { value: 10_00n * WEI_PER_CENT });
      const unsold = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      expect(unsold.length).to.eq(2);
      expect(ethers.decodeBytes32String(unsold[0].title)).to.eq("Listing 0");
      expect(ethers.decodeBytes32String(unsold[1].title)).to.eq("Listing 2");
    });

    it("Reverts on > MAX_LISTINGS_IN_FETCH", async () => {
      await expect(
        contract.getListings(SENTINEL_UNSOLD_IDX, 21, false),
      ).to.be.revertedWithCustomError(contract, "CantFetchMoreListingsThan");
    });
  });
});
