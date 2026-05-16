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

type Signers = {
  deployer: HardhatEthersSigner; // arbitrator
  alice: HardhatEthersSigner; // publisher
  bob: HardhatEthersSigner; // buyer
};

const ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000n;
const WEI_PER_CENT = (1n * 10n ** 24n) / ETH_PRICE_IN_USD_8_DECIMALS;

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

describe("JurorCourt & Escrow Integration (Economics & Slashing)", () => {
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
    };
  });

  beforeEach(async () => {
    ({ contract, address: contractAddress, courtContract } = await deploy());
  });

  describe("Trust Value Scenarios", () => {
    const priceCents = 100_00n; // $100

    beforeEach(async () => {
      const e = await encryptKey(contractAddress, signers.alice.address, 0x123n);
      await contract
        .connect(signers.alice)
        .createListing(
          ethers.encodeBytes32String("Item"),
          priceCents,
          NumCopiesCategory.Infinite,
          ReleaseStrategy.SoftFinality,
          0n,
          e.handles[0],
          e.inputProof,
          "ipfs://dummy",
        );
    });

    it("Scenario 1: New Honest Publisher (100% Trust)", async () => {
      // 0 past rep. Stakes $18. Trust Value should be 10000 (100%).
      const stakeCents = 18_00n;
      const stakeWei = stakeCents * WEI_PER_CENT;
      await contract.connect(signers.alice).depositStake({ value: stakeWei });

      const trustValue = await contract.getTrustValue(0);
      expect(trustValue).to.eq(10000n);
    });

    it("Scenario 2: Veteran Publisher (Capital Efficiency)", async () => {
      const ethSigners = await ethers.getSigners();
      const costWei = priceCents * WEI_PER_CENT;

      for (let i = 0; i < 10; i++) {
        const buyer = ethSigners[3 + i];
        await contract.connect(buyer).buyListing(0n, { value: costWei });
        // The escrow created here will have a new sequentially increasing ID.
        // Wait, the test uses the same `signers.bob` everywhere else. If I use `buyer`, the escrow id will be i+1 because escrow 0 is NOT created by the beforeEach.
        // The `beforeEach` ONLY created a listing. It did not create an escrow.
        // Therefore, the first buy creates escrow 0.
        await contract.connect(buyer).approveDelivery(i, 10); // escrow ids 0-9
      }

      const stakeCents = 8_00n;
      const stakeWei = stakeCents * WEI_PER_CENT;
      await contract.connect(signers.alice).depositStake({ value: stakeWei });

      const trustValue = await contract.getTrustValue(0);
      expect(trustValue).to.eq(10000n);
    });

    it("Scenario 3: Veteran Publisher who stakes NOTHING", async () => {
      const ethSigners = await ethers.getSigners();
      const costWei = priceCents * WEI_PER_CENT;

      for (let i = 1; i <= 10; i++) {
        // test with 10 for speed instead of 100, $10 fees is $1 * 10
        const e = await encryptKey(contractAddress, signers.alice.address, 0x123n);
        await contract.connect(signers.alice).createListing(
          ethers.encodeBytes32String("Item " + i),
          1000_00n, // $1000 so 1% fee is $10. 10 sales * $10 = $100 rep.
          NumCopiesCategory.Infinite,
          ReleaseStrategy.SoftFinality,
          0n,
          e.handles[0],
          e.inputProof,
          "ipfs://dummy",
        );

        const buyer = ethSigners[3 + i];
        await contract.connect(buyer).buyListing(BigInt(i), { value: 1000_00n * WEI_PER_CENT });
        await contract.connect(buyer).approveDelivery(i - 1, 10); // escrow ids 0-9
      }

      // 0 stake
      const trustValue = await contract.getTrustValue(0);
      expect(trustValue).to.eq(5000n); // liquid guarantee is 0, honesty guarantee is 10000, avg 5000
    });

    // NOTE: Removed duplicated/buggy Scenario 3 block that was left over

    it("Scenario 4: The Cautious New Publisher", async () => {
      // 0 past rep. Stakes $8. Trust Value should be ~7222 (72.22%).
      const stakeCents = 8_00n;
      const stakeWei = stakeCents * WEI_PER_CENT;
      await contract.connect(signers.alice).depositStake({ value: stakeWei });

      const trustValue = await contract.getTrustValue(0);
      // Math: LG = 8/8 = 10000. HG = (8+0)/18 = 4444. Avg = 7222.
      expect(trustValue).to.eq(7222n);
    });
  });

  describe("Dispute Workflows", () => {
    const priceCents = 100_00n; // $100
    const costWei = priceCents * WEI_PER_CENT;
    const courtCostCents = 8_00n; // $5 + 3% of $100
    const courtCostWei = courtCostCents * WEI_PER_CENT;
    const deterrenceCents = 10_00n; // 10% of $100
    const deterrenceWei = deterrenceCents * WEI_PER_CENT;

    beforeEach(async () => {
      const e = await encryptKey(contractAddress, signers.alice.address, 0x123n);
      await contract
        .connect(signers.alice)
        .createListing(
          ethers.encodeBytes32String("Item"),
          priceCents,
          NumCopiesCategory.Infinite,
          ReleaseStrategy.SoftFinality,
          0n,
          e.handles[0],
          e.inputProof,
          "ipfs://dummy",
        );
    });

    it("Workflow: Buyer Wins (Fully Collateralized)", async () => {
      // Publisher stakes $18.
      const stakeCents = 18_00n;
      const stakeWei = stakeCents * WEI_PER_CENT;
      await contract.connect(signers.alice).depositStake({ value: stakeWei });

      // Buyer buys
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });

      // Buyer disputes and pays $8 court fee
      const totalCost = courtCostWei + deterrenceWei;
      await contract.connect(signers.bob).raiseDispute(0, { value: totalCost });

      // Fast forward voting window
      await time.increase(3 * 24 * 60 * 60 + 10);

      // Arbitrator rules in favor of Buyer (2)
      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 0, 1, [], [signers.deployer.address]); // 0 seller votes, 1 buyer vote -> buyer wins

      // Assertions
      const pendingBuyer = await contract.getPendingBalance(signers.bob.address);
      // Buyer gets $100 refund (costWei) + full buyer dispute fee refunded + $18 slashed from seller
      const buyerDisputeFee = courtCostWei + ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      expect(pendingBuyer).to.eq(costWei + buyerDisputeFee + courtCostWei + deterrenceWei);

      // Publisher stake is slashed from $18 to $0
      const newStake = await contract.publisherStake(signers.alice.address);
      expect(newStake).to.eq(0n);
    });

    it("Workflow: Buyer Wins (Under-collateralized / Griefing)", async () => {
      // Publisher stakes 0.
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      const totalCost = courtCostWei + deterrenceWei;
      await contract.connect(signers.bob).raiseDispute(0, { value: totalCost });

      await time.increase(3 * 24 * 60 * 60 + 10);
      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 0, 1, [], [signers.deployer.address]);

      // Buyer gets $100 refund ONLY (no slashed funds to claim) + refunded buyer dispute fee
      const buyerDisputeFee = courtCostWei + ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      const pendingBuyer = await contract.getPendingBalance(signers.bob.address);
      expect(pendingBuyer).to.eq(costWei + buyerDisputeFee);

      // Publisher stake remains 0
      const newStake = await contract.publisherStake(signers.alice.address);
      expect(newStake).to.eq(0n);
    });

    it("Workflow: Seller Wins (Reputation Growth)", async () => {
      // Publisher stakes $8
      await contract.connect(signers.alice).depositStake({ value: courtCostWei });

      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      const totalCost = courtCostWei + deterrenceWei;
      await contract.connect(signers.bob).raiseDispute(0, { value: totalCost });

      await time.increase(3 * 24 * 60 * 60 + 10);
      // Arbitrator rules in favor of Seller (1)
      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 1, 0, [signers.deployer.address], []);

      // Seller receives $100 (minus 1% protocol fee) + buyer's deterrence penalty
      const feeWei = 1_00n * WEI_PER_CENT;
      const buyerDeterrenceWei = ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      const pendingSeller = await contract.getPendingBalance(signers.alice.address);
      expect(pendingSeller).to.eq(costWei - feeWei + buyerDeterrenceWei);

      // Trust Value should go up because reputation grew
      const trustValue = await contract.getTrustValue(0);
      expect(trustValue).to.be.gt(7222n); // Higher than Scenario 4 because of added reputation
    });

    it("Workflow: Reputation Damage Multiplier", async () => {
      // 10 successful sales (we need 10 unique buys, meaning 10 separate buyers or 10 separate listings)
      // Let's create 10 separate listings and have bob buy them.
      const costWei = priceCents * WEI_PER_CENT;
      for (let i = 1; i <= 10; i++) {
        const e = await encryptKey(contractAddress, signers.alice.address, 0x123n);
        await contract
          .connect(signers.alice)
          .createListing(
            ethers.encodeBytes32String("Item " + i),
            priceCents,
            NumCopiesCategory.Infinite,
            ReleaseStrategy.SoftFinality,
            0n,
            e.handles[0],
            e.inputProof,
            "ipfs://dummy",
          );
        await contract.connect(signers.bob).buyListing(BigInt(i), { value: costWei });
        await contract.connect(signers.bob).approveDelivery(i - 1, 10);
      }

      // Check trust value with $8 stake
      await contract.connect(signers.alice).depositStake({ value: courtCostWei });
      const trustValueBefore = await contract.getTrustValue(0);
      expect(trustValueBefore).to.eq(10000n); // 100% trust due to rep

      // 11th sale goes wrong, buyer disputes and wins
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });

      // We made 10 purchases above (which created escrows 0 to 9).
      // This new purchase is the 11th, so escrow ID is 10.
      const totalCost = courtCostWei + deterrenceWei;
      await contract.connect(signers.bob).raiseDispute(10, { value: totalCost });

      await time.increase(3 * 24 * 60 * 60 + 10);
      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 0, 1, [], [signers.deployer.address]); // dispute 0

      // Trust Value should drop heavily due to 10x penalty multiplier wiping out rep
      // Note: Because the seller's $8 stake was also slashed to 0, the new TV is 0% (lg=0, hg=0)
      const trustValueAfter = await contract.getTrustValue(0);
      expect(trustValueAfter).to.eq(0n); // Equivalent to 0 rep + 0 stake
    });
  });
});
