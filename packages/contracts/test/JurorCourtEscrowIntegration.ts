import {
  BurnerProxy,
  BurnerProxyFactory,
  BurnerRegistry,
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
import {
  CreateListingArgs,
  TEST_IV,
  TEST_MANIFEST_ID,
  createListingViaProxy,
  deployBurnerStack,
  setupBurnerProxy,
  wireBurnerRegistry,
} from "./helpers";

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
  deployer: HardhatEthersSigner; // arbitrator / OG
  alice: HardhatEthersSigner; // publisher (wallet)
  bob: HardhatEthersSigner; // primary buyer
  aliceBurner: HardhatEthersSigner; // alice's M4 burner EOA
};

const ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000n;
const WEI_PER_CENT = (1n * 10n ** 24n) / ETH_PRICE_IN_USD_8_DECIMALS;

async function deploy(deployer: HardhatEthersSigner) {
  const factory = (await ethers.getContractFactory(
    "FHEListingsGate",
    deployer,
  )) as FHEListingsGate__factory;
  const contract = (await factory.deploy()) as FHEListingsGate;

  const courtFactory = (await ethers.getContractFactory(
    "JurorCourt",
    deployer,
  )) as JurorCourt__factory;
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

describe("JurorCourt & Escrow Integration (Economics & Slashing) — M4 burner-routed", () => {
  let signers: Signers;
  let contract: FHEListingsGate;
  let courtContract: JurorCourt;
  let contractAddress: string;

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
      // used by Scenarios 2/3 below (3..12).
      aliceBurner: ethSigners[15],
    };
  });

  beforeEach(async () => {
    ({ contract, address: contractAddress, courtContract } = await deploy(signers.deployer));
    ({ registry, factory } = await deployBurnerStack(signers.deployer));
    await wireBurnerRegistry(signers.deployer, registry, contract, courtContract);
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

    beforeEach(async () => {
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Item"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0x123n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);
    });

    it("Scenario 1: New Honest Publisher (100% Trust)", async () => {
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

      for (let i = 1; i <= 10; i++) {
        const args = await makeArgs({
          title: ethers.encodeBytes32String("Item " + i),
          priceCentsUSD: 1000_00n,
          copies: NumCopiesCategory.Infinite,
          releaseStrategy: ReleaseStrategy.SoftFinality,
          numCopies: 0n,
          clearKey: 0x123n,
        });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

        const buyer = ethSigners[3 + i];
        await contract.connect(buyer).buyListing(BigInt(i), { value: 1000_00n * WEI_PER_CENT });
        await contract.connect(buyer).approveDelivery(i - 1, 10);
      }

      const trustValue = await contract.getTrustValue(0);
      expect(trustValue).to.eq(5000n);
    });

    it("Scenario 4: The Cautious New Publisher", async () => {
      const stakeCents = 8_00n;
      const stakeWei = stakeCents * WEI_PER_CENT;
      await contract.connect(signers.alice).depositStake({ value: stakeWei });

      const trustValue = await contract.getTrustValue(0);
      expect(trustValue).to.eq(7222n);
    });
  });

  describe("Dispute Workflows", () => {
    const priceCents = 100_00n;
    const costWei = priceCents * WEI_PER_CENT;
    const courtCostCents = 8_00n;
    const courtCostWei = courtCostCents * WEI_PER_CENT;
    const deterrenceCents = 10_00n;
    const deterrenceWei = deterrenceCents * WEI_PER_CENT;

    beforeEach(async () => {
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Item"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0x123n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);
    });

    it("Workflow: Buyer Wins (Fully Collateralized)", async () => {
      const stakeCents = 18_00n;
      const stakeWei = stakeCents * WEI_PER_CENT;
      await contract.connect(signers.alice).depositStake({ value: stakeWei });

      await contract.connect(signers.bob).buyListing(0n, { value: costWei });

      const totalCost = courtCostWei + deterrenceWei;
      await contract.connect(signers.bob).raiseDispute(0, { value: totalCost });

      await time.increase(3 * 24 * 60 * 60 + 10);

      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 0, 1, [], [signers.deployer.address]);

      const pendingBuyer = await contract.getPendingBalance(signers.bob.address);
      const buyerDisputeFee = courtCostWei + ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      expect(pendingBuyer).to.eq(costWei + buyerDisputeFee + courtCostWei + deterrenceWei);

      const newStake = await contract.publisherStake(signers.alice.address);
      expect(newStake).to.eq(0n);
    });

    it("Workflow: Buyer Wins (Under-collateralized / Griefing)", async () => {
      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      const totalCost = courtCostWei + deterrenceWei;
      await contract.connect(signers.bob).raiseDispute(0, { value: totalCost });

      await time.increase(3 * 24 * 60 * 60 + 10);
      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 0, 1, [], [signers.deployer.address]);

      const buyerDisputeFee = courtCostWei + ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      const pendingBuyer = await contract.getPendingBalance(signers.bob.address);
      expect(pendingBuyer).to.eq(costWei + buyerDisputeFee);

      const newStake = await contract.publisherStake(signers.alice.address);
      expect(newStake).to.eq(0n);
    });

    it("Workflow: Seller Wins (Reputation Growth)", async () => {
      await contract.connect(signers.alice).depositStake({ value: courtCostWei });

      await contract.connect(signers.bob).buyListing(0n, { value: costWei });
      const totalCost = courtCostWei + deterrenceWei;
      await contract.connect(signers.bob).raiseDispute(0, { value: totalCost });

      await time.increase(3 * 24 * 60 * 60 + 10);
      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 1, 0, [signers.deployer.address], []);

      const feeWei = 1_00n * WEI_PER_CENT;
      const buyerDeterrenceWei = ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      const pendingSeller = await contract.getPendingBalance(signers.alice.address);
      expect(pendingSeller).to.eq(costWei - feeWei + buyerDeterrenceWei);

      const trustValue = await contract.getTrustValue(0);
      expect(trustValue).to.be.gt(7222n);
    });

    it("Workflow: Reputation Damage Multiplier", async () => {
      const ethSigners = await ethers.getSigners();
      const localCostWei = priceCents * WEI_PER_CENT;
      for (let i = 1; i <= 10; i++) {
        const args = await makeArgs({
          title: ethers.encodeBytes32String("Item " + i),
          priceCentsUSD: priceCents,
          copies: NumCopiesCategory.Infinite,
          releaseStrategy: ReleaseStrategy.SoftFinality,
          numCopies: 0n,
          clearKey: 0x123n,
        });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

        const buyer = ethSigners[3 + i];
        await contract.connect(buyer).buyListing(BigInt(i), { value: localCostWei });
        await contract.connect(buyer).approveDelivery(i - 1, 10); // escrow ids 0-9
      }

      await contract.connect(signers.alice).depositStake({ value: courtCostWei });
      const trustValueBefore = await contract.getTrustValue(0);
      expect(trustValueBefore).to.eq(10000n);

      await contract.connect(signers.bob).buyListing(0n, { value: localCostWei });

      const totalCost = courtCostWei + deterrenceWei;
      await contract.connect(signers.bob).raiseDispute(10, { value: totalCost });

      await time.increase(3 * 24 * 60 * 60 + 10);
      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 0, 1, [], [signers.deployer.address]);

      const trustValueAfter = await contract.getTrustValue(0);
      expect(trustValueAfter).to.eq(0n);
    });
  });
});
