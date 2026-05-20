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
  ZERO_IV,
  ZERO_MANIFEST_ID,
  createListingViaProxy,
  deployBurnerStack,
  setupBurnerProxy,
  wireBurnerRegistry,
} from "./helpers";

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

// `signers.aliceBurner` deliberately sits past the buyer indices used by the
// other suites (0..12 in JurorCourtEscrowIntegration, 0..3 here and the
// 10-buyer loop in the Reputation Damage Multiplier test which reaches up to
// ethSigners[13]). Indices 10..14 are reserved by `Burner.ts`. 15+ is safe.
type Signers = {
  deployer: HardhatEthersSigner; // arbitrator / OG
  alice: HardhatEthersSigner; // publisher (wallet)
  bob: HardhatEthersSigner; // buyer 1
  charlie: HardhatEthersSigner; // buyer 2
  aliceBurner: HardhatEthersSigner; // alice's M4 burner EOA
};

const ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000n;
const WEI_PER_CENT = (1n * 10n ** 24n) / ETH_PRICE_IN_USD_8_DECIMALS;
const SENTINEL_UNSOLD_IDX = 0n;
const SENTINEL_SOLD_IDX = 1n;
const SENTINEL_DELISTED_IDX = 2n;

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

// Encrypt for FHE submission. The `signerAddress` passed to `createEncryptedInput`
// is the EOA / contract that will actually submit the proof on-chain. After M4
// that is the BurnerProxy (not the wallet) because `createListing` is called via
// `proxy.executeBatch`, so the proxy is `msg.sender` for the FHE precompile.
async function encryptKey(contractAddress: string, signerAddress: string, clearKey: bigint) {
  return fhevm.createEncryptedInput(contractAddress, signerAddress).add128(clearKey).encrypt();
}

describe("FHEListingsGate (M4 burner-routed createListing)", () => {
  let signers: Signers;
  let contract: FHEListingsGate;
  let courtContract: JurorCourt;
  let contractAddress: string;

  // Burner stack — fresh per test (registry has process-wide state otherwise).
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
      charlie: ethSigners[3],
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

  /// Convenience: build the M4 args tuple with sensible defaults so existing
  /// test bodies don't have to repeat the positional ABI ordering for every
  /// listing they create.
  async function makeArgs(
    overrides: Partial<{
      title: string;
      priceCentsUSD: bigint;
      copies: NumCopiesCategory;
      releaseStrategy: ReleaseStrategy;
      numCopies: bigint;
      clearKey: bigint;
      iv: string;
      manifestId: string;
      metaEvidenceURI: string;
    }>,
  ): Promise<CreateListingArgs> {
    const title = overrides.title ?? ethers.encodeBytes32String("Sample");
    const priceCentsUSD = overrides.priceCentsUSD ?? 10_00n;
    const copies = overrides.copies ?? NumCopiesCategory.One;
    const releaseStrategy = overrides.releaseStrategy ?? ReleaseStrategy.SoftFinality;
    const numCopies = overrides.numCopies ?? 1n;
    const clearKey = overrides.clearKey ?? 0x1n;
    const iv = overrides.iv ?? TEST_IV;
    const manifestId = overrides.manifestId ?? TEST_MANIFEST_ID;
    const metaEvidenceURI = overrides.metaEvidenceURI ?? "ipfs://dummy";
    const enc = await encryptKey(contractAddress, aliceProxyAddr, clearKey);
    return [
      title,
      priceCentsUSD,
      copies,
      releaseStrategy,
      numCopies,
      enc.handles[0] as unknown as string,
      enc.inputProof as unknown as string,
      iv,
      manifestId,
      metaEvidenceURI,
    ];
  }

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

  // ==================== M4 resolver semantics ====================
  describe("M4: burner resolver", () => {
    it("Direct EOA createListing reverts (no proxy / no resolver)", async () => {
      // The pre-M4 call shape (alice signs createListing herself) MUST now
      // fail because `BurnerProxy(msg.sender).burner()` reverts when
      // `msg.sender` is an EOA (no code).
      const args = await makeArgs({});
      // Encrypt against the EOA so it would otherwise be valid input.
      const enc = await encryptKey(contractAddress, signers.alice.address, 0x1n);
      args[5] = enc.handles[0] as unknown as string;
      args[6] = enc.inputProof as unknown as string;
      await expect(contract.connect(signers.alice).createListing(...args)).to.be.reverted;
    });

    it("Reverts with BurnerNotRegistered when proxy's burner is unregistered", async () => {
      // Use an unrelated signer's burner. Deploy a proxy for it directly
      // through the factory (permissionless) without registering — the proxy
      // exists but the registry has no record of the burner.
      const ghostBurner = (await ethers.getSigners())[16];
      await factory.connect(signers.deployer).deployProxy(ghostBurner.address);
      const ghostProxyAddr = await factory.predictProxyAddress(ghostBurner.address);
      const ghostProxy = (await ethers.getContractAt(
        "BurnerProxy",
        ghostProxyAddr,
        ghostBurner,
      )) as BurnerProxy;

      const enc = await encryptKey(contractAddress, ghostProxyAddr, 0x1n);
      const args: CreateListingArgs = [
        ethers.encodeBytes32String("Ghost"),
        10_00n,
        NumCopiesCategory.One,
        ReleaseStrategy.SoftFinality,
        1n,
        enc.handles[0] as unknown as string,
        enc.inputProof as unknown as string,
        TEST_IV,
        TEST_MANIFEST_ID,
        "ipfs://dummy",
      ];
      const data = contract.interface.encodeFunctionData("createListing", args);
      await expect(
        ghostProxy
          .connect(ghostBurner)
          .executeBatch([{ to: contractAddress, value: 0n, data }]),
      ).to.be.revertedWithCustomError(contract, "BurnerNotRegistered");
    });

    it("Persists the IV in plaintext alongside the listing", async () => {
      const customIv = "0xdeadbeefcafebabe01234567";
      const args = await makeArgs({ iv: customIv });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);
      const listing = await contract.listings(0);
      expect(listing.iv).to.eq(customIv);
    });

    it("Stores the resolved wallet as `publisher`, not the calling proxy", async () => {
      const args = await makeArgs({});
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);
      const listing = await contract.listings(0);
      expect(listing.publisher).to.eq(signers.alice.address);
      // Sanity: `msg.sender` inside createListing was the proxy, but the
      // resolver redirects identity to the wallet — proxy address must NOT
      // appear anywhere in publisher slots.
      expect(listing.publisher).to.not.eq(aliceProxyAddr);

      // Same for `publisherToIdx`: alice (the wallet) should now have a
      // record, the proxy should not.
      const [addrFromAlice] = await contract.connect(signers.alice).getSelfPublisherProfile();
      expect(addrFromAlice).to.eq(signers.alice.address);
    });

    it("Reverts with RegistryAlreadySet when OG attempts a second setBurnerRegistry (Phase 1)", async () => {
      // `beforeEach` wired the registry already, so any further call must
      // revert — even attempts to clear via zero, even by the OG, even with
      // the existing address. This is the non-upgradeable anchor that
      // forecloses the OG-key-compromise privacy-redirect attack (security
      // remediation #2).
      await expect(
        contract.connect(signers.deployer).setBurnerRegistry(await registry.getAddress()),
      ).to.be.revertedWithCustomError(contract, "RegistryAlreadySet");
      await expect(
        contract.connect(signers.deployer).setBurnerRegistry(ethers.ZeroAddress),
      ).to.be.revertedWithCustomError(contract, "RegistryAlreadySet");
    });

    it("setBurnerRegistry is OG-gated (OG gate runs before the one-shot check is reached)", async () => {
      await expect(
        contract.connect(signers.alice).setBurnerRegistry(await registry.getAddress()),
      ).to.be.revertedWithCustomError(contract, "NotOg");
    });

    it("setBurnerRegistry rejects zero address on a fresh deploy (InvalidBurnerRegistry)", async () => {
      // Fresh, unwired gate — we can exercise the zero-address branch only
      // before the one-shot fires.
      const freshFactory = (await ethers.getContractFactory(
        "FHEListingsGate",
        signers.deployer,
      )) as FHEListingsGate__factory;
      const fresh = (await freshFactory.deploy()) as FHEListingsGate;
      await expect(
        fresh.connect(signers.deployer).setBurnerRegistry(ethers.ZeroAddress),
      ).to.be.revertedWithCustomError(fresh, "InvalidBurnerRegistry");
    });

    it("createListing rejects bytes32(0) manifestId (Phase 1)", async () => {
      const args = await makeArgs({ manifestId: ZERO_MANIFEST_ID });
      const data = contract.interface.encodeFunctionData("createListing", args);
      await expect(
        aliceProxy
          .connect(signers.aliceBurner)
          .executeBatch([{ to: contractAddress, value: 0n, data }]),
      ).to.be.revertedWithCustomError(contract, "InvalidManifestId");
    });

    it("Persists manifestId byte-for-byte alongside the listing (Phase 1)", async () => {
      const customManifestId =
        "0xdeadbeefcafebabe0123456789abcdefdeadbeefcafebabe0123456789abcdef";
      const args = await makeArgs({ manifestId: customManifestId });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);
      const listing = await contract.listings(0);
      expect(listing.manifestId).to.eq(customManifestId);
    });

    it("Grants FHE ACL to the resolved wallet (cross-device recovery handle)", async () => {
      // The contract calls `FHE.allow(keyCt, wallet)` at createListing time.
      // We can't easily decrypt here, but we can sanity-check via the
      // fhevm test plugin that the wallet has been granted ACL by attempting
      // a userDecrypt-equivalent: the plugin exposes `userDecryptEuint`.
      const clearKey = 0xfeed_dead_beef_cafe_0123_4567_89ab_cdefn;
      const args = await makeArgs({ clearKey });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

      const listing = await contract.listings(0);
      const handle = listing.keyCt;

      // Alice (the resolved wallet) should be allowed to decrypt.
      const decrypted = await fhevm.userDecryptEuint(
        FhevmType.euint128,
        handle,
        contractAddress,
        signers.alice,
      );
      expect(decrypted).to.eq(clearKey);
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

      const args = await makeArgs({
        title: ethers.encodeBytes32String("Trust Test"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

      // Before staking: Trust should be 0
      let trust = await contract.getTrustValue(0n);
      expect(trust).to.eq(0n);

      // Stake bare minimum for court cost
      await contract.connect(signers.alice).depositStake({ value: courtCostWei });
      trust = await contract.getTrustValue(0n);
      expect(trust).to.eq(7222n);

      await contract.connect(signers.alice).depositStake({ value: deterrenceWei });
      trust = await contract.getTrustValue(0n);
      expect(trust).to.eq(10000n);
    });
  });

  // ==================== Listing Creation & Fees ====================
  describe("Creating & Buying Listings", () => {
    const title = ethers.encodeBytes32String("Sample");
    const clearKey = 0xdeadbeefcafebabe0123456789abcdefn;

    it("Reverts on insufficient funds", async () => {
      const args = await makeArgs({
        title,
        priceCentsUSD: 100_00n,
        copies: NumCopiesCategory.N,
        numCopies: 10n,
        clearKey,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);
      await expect(
        contract.connect(signers.bob).buyListing(0n, { value: 100n }),
      ).to.be.revertedWithCustomError(contract, "InsufficientFunds");
    });

    it("Bad numCopies for category N", async () => {
      const args = await makeArgs({
        title,
        priceCentsUSD: 100_00n,
        copies: NumCopiesCategory.N,
        numCopies: 0n,
        clearKey,
      });
      // Inner createListing reverts; assembly bubble in BurnerProxy carries
      // the custom error back through executeBatch.
      const data = contract.interface.encodeFunctionData("createListing", args);
      await expect(
        aliceProxy
          .connect(signers.aliceBurner)
          .executeBatch([{ to: contractAddress, value: 0n, data }]),
      ).to.be.revertedWithCustomError(contract, "BadNumberOfCopies");
    });

    it("Creates listing and auto-adds publisher (wallet, not proxy)", async () => {
      const args = await makeArgs({
        title,
        priceCentsUSD: 50_00n,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SafeFinality,
        numCopies: 0n,
        clearKey,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

      const listing = await contract.listings(0);
      expect(listing.publisher).to.eq(signers.alice.address);
      const [, total] = await contract.connect(signers.alice).getSelfPublisherProfile();
      expect(total).to.eq(1n);
    });
  });

  // ==================== Escrow, Fees & Dispute ====================
  describe("Escrow, Fees, & Dispute System", () => {
    const title = ethers.encodeBytes32String("Escrow Test");
    const priceCents = 100_00n; // $100.00
    const costWei = priceCents * WEI_PER_CENT;
    const expectedFeeCents = 100n; // 1% of $100 = $1
    const expectedEscrowWei = (priceCents - expectedFeeCents) * WEI_PER_CENT;

    let courtCostWei: bigint;
    let deterrenceWei: bigint;

    beforeEach(async () => {
      courtCostWei = (5_00n + (priceCents * 3n) / 100n) * WEI_PER_CENT;
      deterrenceWei = ((priceCents * 10n) / 100n) * WEI_PER_CENT;

      const args = await makeArgs({
        title,
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0xdeadbeefn,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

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

      let availableStake =
        (await contract.publisherStake(signers.alice.address)) -
        (await contract.publisherLockedStake(signers.alice.address));
      expect(availableStake).to.eq(0n);

      await contract.connect(signers.bob).approveDelivery(0, 10);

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

      const extraData = ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [priceCents]);
      const courtCost = await courtContract.arbitrationCost(extraData);
      const deterrencePenalty = ((priceCents * 3n) / 100n) * WEI_PER_CENT;
      const totalCost = courtCost + deterrencePenalty;

      await contract.connect(signers.bob).raiseDispute(0, { value: totalCost });

      await expect(
        contract.connect(signers.alice).withdrawStake(100n),
      ).to.be.revertedWithCustomError(contract, "InsufficientFunds");

      await time.increase(3 * 24 * 60 * 60 + 10);

      await courtContract
        .connect(signers.deployer)
        .executeRuling(0, 0, 1, [], [signers.deployer.address]);

      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.DisputeEndedBuyerWon);

      const pendingBob = await contract.getPendingBalance(signers.bob.address);
      const totalSlashWei = courtCostWei + deterrenceWei;

      expect(pendingBob).to.eq(costWei + totalSlashWei + totalCost);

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

      await expect(
        courtContract.connect(signers.alice).executeRuling(0, 0, 1, [], [signers.deployer.address]),
      ).to.be.revertedWithCustomError(courtContract, "OnlyAdmin");
    });

    it("Publisher delisting (One copy) removes from unsold list and bypasses escrow", async () => {
      const args = await makeArgs({
        title,
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.One,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 1n,
        clearKey: 0x123n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

      // alice (the wallet) self-buys her own listing — this is direct-EOA;
      // `buyListing` does NOT go through the proxy, and the self-buy check
      // compares msg.sender to listing.publisher (which is now alice).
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
      const args = await makeArgs({
        title: ethers.encodeBytes32String("One"),
        priceCentsUSD: 10_00n,
        copies: NumCopiesCategory.One,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 1n,
        clearKey: 0x999n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);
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
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Safe"),
        priceCentsUSD: 10_00n,
        copies: NumCopiesCategory.One,
        releaseStrategy: ReleaseStrategy.SafeFinality,
        numCopies: 1n,
        clearKey: 0xabcn,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);
      listingIdx = 0n;
    });

    it("SoftFinality releases key immediately", async () => {
      const clearKey = 0xabc123n;
      const args = await makeArgs({
        title: ethers.encodeBytes32String("SoftFinality Test"),
        priceCentsUSD: 10_00n,
        copies: NumCopiesCategory.One,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 1n,
        clearKey,
      });

      const lengthHex = await ethers.provider.getStorage(contractAddress, 1);
      const currentLength = BigInt(lengthHex);

      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

      const newListingIdx = currentLength;

      await contract
        .connect(signers.bob)
        .buyListing(newListingIdx, { value: 10_00n * WEI_PER_CENT });

      await expect(
        contract.connect(signers.bob).allowBuyerToAccess(newListingIdx),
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
      const args = await makeArgs({
        title: ethers.encodeBytes32String("HardFinality Test"),
        priceCentsUSD: 10_00n,
        copies: NumCopiesCategory.One,
        releaseStrategy: ReleaseStrategy.HardFinality,
        numCopies: 1n,
        clearKey,
      });

      const lengthHex = await ethers.provider.getStorage(contractAddress, 1);
      const currentLength = BigInt(lengthHex);

      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

      await contract
        .connect(signers.bob)
        .buyListing(currentLength, { value: 10_00n * WEI_PER_CENT });

      await mine(63);

      await expect(
        contract.connect(signers.bob).allowBuyerToAccess(currentLength),
      ).to.be.revertedWithCustomError(contract, "FinalityNotSatisfied");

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
      for (let i = 0; i < 3; i++) {
        const args = await makeArgs({
          title: ethers.encodeBytes32String(`Listing ${i}`),
          priceCentsUSD: 10_00n,
          copies: NumCopiesCategory.One,
          releaseStrategy: ReleaseStrategy.SoftFinality,
          numCopies: 1n,
          clearKey: 0x1n,
        });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);
      }
    });

    it("Forward traversal returns oldest-first", async () => {
      const [res, idxs] = await contract.getListings(SENTINEL_UNSOLD_IDX, 3, false);
      expect(res.length).to.eq(3);
      expect(idxs.length).to.eq(3);
      expect(ethers.decodeBytes32String(res[0].title)).to.eq("Listing 0");
      expect(idxs[0]).to.eq(0n);
      expect(idxs[1]).to.eq(1n);
      expect(idxs[2]).to.eq(2n);
    });

    it("Backward traversal returns newest-first", async () => {
      const [res, idxs] = await contract.getListings(SENTINEL_UNSOLD_IDX, 3, true);
      expect(ethers.decodeBytes32String(res[0].title)).to.eq("Listing 2");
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

      for (let i = 0; i < fetched.length; i++) {
        const canonical = await contract.listings(idxs[i]);
        expect(canonical.title).to.eq(fetched[i].title);
        expect(canonical.publisher).to.eq(fetched[i].publisher);
        expect(canonical.priceCentsUSD).to.eq(fetched[i].priceCentsUSD);
        expect(canonical.status).to.eq(fetched[i].status);
      }

      const targetIdx = idxs[1];
      await contract
        .connect(signers.bob)
        .buyListing(targetIdx, { value: 10_00n * WEI_PER_CENT });

      const bought = await contract.listings(targetIdx);
      expect(bought.status).to.eq(ListingStatus.Sold);
    });
  });

  // Ensure the test-only ZERO_IV constant is exercised somewhere so unused-import
  // lints stay clean even if the suite is trimmed in the future.
  it("Sanity: ZERO_IV constant matches 12 zero bytes", () => {
    expect(ZERO_IV).to.eq("0x000000000000000000000000");
  });
});
