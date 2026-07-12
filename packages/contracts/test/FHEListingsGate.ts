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
import { FhevmType } from "@fhevm/hardhat-plugin";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { mine, time } from "@nomicfoundation/hardhat-network-helpers";
import {
  CourtVoters,
  CreateListingArgs,
  TEST_IV,
  TEST_MANIFEST_ID,
  TEST_WINDOWS,
  ZERO_IV,
  ZERO_MANIFEST_ID,
  castVoteViaProxy,
  createListingViaProxy,
  deployBurnerStack,
  deployGateFactory,
  deployMockAggregator,
  finalizeDispute,
  gateCtorArgs,
  ruleViaCourt,
  setupBurnerProxy,
  setupCourtVoters,
  wireBurnerProxyFactory,
  wireArbitrable,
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
  AwaitingFinalization = 7,
}
enum ListingStatus {
  Active = 0,
  Sold = 1,
  Delisted = 2,
}
// SR4: court-tier picker on raiseDispute. v1 fast-lane is `Small` only.
enum CourtTier {
  Small = 0,
  Medium = 1,
  Large = 2,
}

// `signers.aliceBurner` deliberately sits past the buyer indices used by the
// other suites (0..12 in JurorCourtEscrowIntegration, 0..3 here and the
// 10-buyer loop in the Reputation Damage Multiplier test which reaches up to
// ethSigners[13]). Indices 10..14 are reserved by `Burner.ts`. 15+ is safe.
type Signers = {
  deployer: HardhatEthersSigner; // arbitrator / OG / SR4 admin voter
  alice: HardhatEthersSigner; // publisher (wallet)
  bob: HardhatEthersSigner; // buyer 1
  charlie: HardhatEthersSigner; // buyer 2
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
// SR1: wei-flat base court cost (STAKE_REDESIGN_SPEC.md §3.3.1).
const BASE_COURT_COST_WEI = 25n * 10n ** 14n; // 0.0025 ether
const SENTINEL_UNSOLD_IDX = 0n;
const SENTINEL_SOLD_IDX = 1n;
const SENTINEL_DELISTED_IDX = 2n;
// SR3 — STAKE_REDESIGN_SPEC.md §3.4.
const SENTINEL_UNDERSTAKED_IDX = 3n;

// M26.1 (Finding 5): mirror the contract's scale-then-divide snapshot — the
// `WEI_PER_CENT` multiply happens BEFORE the `/100`. Identical to the old
// divide-first form for "round" prices (where priceCents*pct % 100 == 0), but
// non-zero for cheap listings (sub-$0.34 court-cost, sub-$0.10 deterrence).
function courtCostWeiFor(priceCents: bigint): bigint {
  return BASE_COURT_COST_WEI + (priceCents * 3n * WEI_PER_CENT) / 100n;
}
function deterrenceWeiFor(priceCents: bigint): bigint {
  return (priceCents * 10n * WEI_PER_CENT) / 100n;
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
    priceFeed,
  };
}

// Encrypt for FHE submission. The `signerAddress` passed to `createEncryptedInput`
// is the EOA / contract that will actually submit the proof on-chain. After M4
// that is the BurnerProxy (not the wallet) because `createListing` is called via
// `proxy.executeBatch`, so the proxy is `msg.sender` for the FHE precompile.
async function encryptKey(contractAddress: string, signerAddress: string, clearKey: bigint) {
  return fhevm.createEncryptedInput(contractAddress, signerAddress).add128(clearKey).encrypt();
}

describe("FHEListingsGate (SR1 per-listing stake binding + snapshot dispute costs)", () => {
  let signers: Signers;
  let contract: FHEListingsGate;
  let courtContract: JurorCourt;
  let contractAddress: string;
  let courtAddress: string;
  let voters: CourtVoters;
  // M25.0: the mock ETH/USD feed behind this fixture's gate, exposed so the
  // oracle negative tests can drive it stale / out-of-band.
  let priceFeed: MockV3Aggregator;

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
      // SR4 voter slots — indices reserved by Burner.ts run from 10..14;
      // 15 is aliceBurner; 17..18 are unused elsewhere.
      ai1: ethSigners[17],
      ai2: ethSigners[18],
      // M16.0 juror burner EOAs — high slots (20..22) past every fixture in
      // this file (buyers 0..13, aliceBurner 15, the index-16 "ghost"/bob
      // burner fixtures, ai1/ai2 17/18). Requires hardhat accounts count ≥ 23.
      adminBurner: ethSigners[20],
      ai1Burner: ethSigners[21],
      ai2Burner: ethSigners[22],
    };
  });

  beforeEach(async () => {
    ({
      contract,
      address: contractAddress,
      courtContract,
      courtAddress,
      priceFeed,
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
      const args = await makeArgs({});
      const enc = await encryptKey(contractAddress, signers.alice.address, 0x1n);
      args[5] = enc.handles[0] as unknown as string;
      args[6] = enc.inputProof as unknown as string;
      await expect(contract.connect(signers.alice).createListing(...args)).to.be.reverted;
    });

    it("Reverts with BurnerNotRegistered when proxy's burner is unregistered", async () => {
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
        ghostProxy.connect(ghostBurner).executeBatch([{ to: contractAddress, value: 0n, data }]),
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
      expect(listing.publisher).to.not.eq(aliceProxyAddr);
      const [addrFromAlice] = await contract.connect(signers.alice).getSelfPublisherProfile();
      expect(addrFromAlice).to.eq(signers.alice.address);
    });

    it("Reverts with RegistryAlreadySet when OG attempts a second setBurnerRegistry (Phase 1)", async () => {
      await expect(
        contract.connect(signers.deployer).setBurnerRegistry(await registry.getAddress()),
      ).to.be.revertedWithCustomError(contract, "RegistryAlreadySet");
      await expect(
        contract.connect(signers.deployer).setBurnerRegistry(ethers.ZeroAddress),
      ).to.be.revertedWithCustomError(contract, "RegistryAlreadySet");
    });

    it("setBurnerRegistry is OG-gated (OG gate runs before the one-shot check is reached)", async () => {
      // Asserted via staticCall (eth_call), not a tx: @fhevm/hardhat-plugin@0.4.2
      // crashes ("Fhevm assertion failed", FhevmProviderExtender._handleEthSend-
      // Transaction) when a reverting eth_sendTransaction surfaces as a Provider-
      // Error — which happens here because EDR can't decode this inlined-`isOg`
      // NotOg revert under viaIR (offset-sensitive; ogWithdraw's NotOg decodes
      // fine). eth_call isn't intercepted by the plugin, so it decodes NotOg
      // normally. Test-env only — Sepolia decodes the selector from the ABI.
      await expect(
        contract.connect(signers.alice).setBurnerRegistry.staticCall(await registry.getAddress()),
      ).to.be.revertedWithCustomError(contract, "NotOg");
    });

    it("setBurnerRegistry rejects zero address on a fresh deploy (InvalidBurnerRegistry)", async () => {
      const freshFactory = await deployGateFactory(signers.deployer);
      const freshFeed = await deployMockAggregator(signers.deployer);
      const fresh = (await freshFactory.deploy(
        ...gateCtorArgs(await freshFeed.getAddress()),
      )) as FHEListingsGate;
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
      const customManifestId = "0xdeadbeefcafebabe0123456789abcdefdeadbeefcafebabe0123456789abcdef";
      const args = await makeArgs({ manifestId: customManifestId });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);
      const listing = await contract.listings(0);
      expect(listing.manifestId).to.eq(customManifestId);
    });

    it("Grants FHE ACL to the resolved wallet (cross-device recovery handle)", async () => {
      const clearKey = 0xfeed_dead_beef_cafe_0123_4567_89ab_cdefn;
      const args = await makeArgs({ clearKey });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

      const listing = await contract.listings(0);
      const handle = listing.keyCt;

      // Fact #1 for M15 cross-device recovery: the stored euint128 handle is
      // the content-addressed equal of the publish-time external input handle
      // (`FHE.fromExternal(inputKeyCt, proof)` returns a handle == inputKeyCt).
      // M15 feeds this on-chain `keyCt` back in as the metaEvidence
      // `fheHandleHex`, so byte-identical manifest rebuild depends on this
      // equality holding — not merely on the handle decrypting correctly.
      const inputKeyCt = args[5] as unknown as Uint8Array;
      expect(ethers.hexlify(handle)).to.eq(ethers.hexlify(inputKeyCt));

      const decrypted = await fhevm.userDecryptEuint(
        FhevmType.euint128,
        handle,
        contractAddress,
        signers.alice,
      );
      expect(decrypted).to.eq(clearKey);
    });
  });

  // ============== M16.1: juror content access on dispute ==============
  describe("M16.1 — juror content access on dispute", () => {
    it("grants the v1 juror set FHE ACL on the disputed key; a non-juror cannot decrypt", async () => {
      const clearKey = 0xc0de_face_feed_babe_0123_4567_89ab_cdefn;
      const priceCents = 10_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);

      // Publish (alice) with a known content key, then buy (bob) + dispute.
      const args = await makeArgs({ priceCentsUSD: priceCents, clearKey });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });

      const costWei = priceCents * WEI_PER_CENT;
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: cc + dt });

      const { keyCt } = await contract.listings(0);

      // Each v1 juror {admin (= deployer), ai1, ai2} can now userDecrypt the
      // listing's content key — the grant the dispute path added.
      for (const juror of [signers.deployer, signers.ai1, signers.ai2]) {
        const decrypted = await fhevm.userDecryptEuint(
          FhevmType.euint128,
          keyCt,
          contractAddress,
          juror,
        );
        expect(decrypted).to.eq(clearKey);
      }

      // A non-juror, non-buyer (charlie) is not on the ACL and cannot decrypt.
      let charlieDecryptFailed = false;
      try {
        await fhevm.userDecryptEuint(FhevmType.euint128, keyCt, contractAddress, signers.charlie);
      } catch {
        charlieDecryptFailed = true;
      }
      expect(charlieDecryptFailed).to.eq(true);
    });
  });

  // ==================== Per-listing stake binding (SR1) ====================
  describe("Per-listing stake binding", () => {
    it("createListing seals stakedWei from msg.value and snapshots dispute costs", async () => {
      const priceCents = 100_00n;
      const stakeWei = courtCostWeiFor(priceCents) + deterrenceWeiFor(priceCents);
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Stake Test"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stakeWei,
      });

      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(stakeWei);
      expect(listing.snapshotCourtCostWei).to.eq(courtCostWeiFor(priceCents));
      expect(listing.snapshotDeterrenceWei).to.eq(deterrenceWeiFor(priceCents));
      expect(listing.liveEscrowCount).to.eq(0n);
    });

    it("Trust value reflects per-listing stake — covers liquid and honesty fractions", async () => {
      const priceCents = 100_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);

      // Listing 0: zero stake → trust = 0.
      const args0 = await makeArgs({
        title: ethers.encodeBytes32String("Trust 0"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args0);
      expect(await contract.getTrustValue(0n)).to.eq(0n);

      // Listing 1: stake = courtCostWei only → liquid 100%, honesty stS / (cc+dt).
      const args1 = await makeArgs({
        title: ethers.encodeBytes32String("Trust 1"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0x2n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args1, { value: cc });
      const liquid1 = 10000n;
      const honesty1 = (cc * 10000n) / (cc + dt);
      expect(await contract.getTrustValue(1n)).to.eq(liquid1 / 2n + honesty1 / 2n);

      // Listing 2: full stake (cc+dt) → trust = 100%.
      const args2 = await makeArgs({
        title: ethers.encodeBytes32String("Trust 2"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0x3n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args2, {
        value: cc + dt,
      });
      expect(await contract.getTrustValue(2n)).to.eq(10000n);
    });

    // Spec §6 case 1: cross-listing isolation + reputation propagation +
    // perfect-trust cap. Listing B uses a higher priceCentsUSD than A/C so
    // its honesty term doesn't saturate at the cap, letting us observe the
    // capWei boundary through trust-value arithmetic.
    it("§6.1 — cross-listing stake is isolated; reputation propagates publisher-wide; over-stake caps", async () => {
      const priceSmall = 100_00n; // $100 (used for A and C)
      const priceLarge = 1000_00n; // $1000 (used for B — measurement listing)
      const ccA = courtCostWeiFor(priceSmall);
      const dtA = deterrenceWeiFor(priceSmall);
      const ceilingA = ccA + dtA;
      const ccB = courtCostWeiFor(priceLarge);
      const dtB = deterrenceWeiFor(priceLarge);

      // A: half-staked (cc only) at $100.
      const argsA = await makeArgs({
        title: ethers.encodeBytes32String("A"),
        priceCentsUSD: priceSmall,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0x11n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, argsA, {
        value: ccA,
      });
      // B: zero-staked at $1000 — measurement target.
      const argsB = await makeArgs({
        title: ethers.encodeBytes32String("B"),
        priceCentsUSD: priceLarge,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0x22n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, argsB);

      // Per-listing isolation: each listing reports its own bound.
      const trustABefore = await contract.getTrustValue(0n);
      const trustBBefore = await contract.getTrustValue(1n);
      expect(trustABefore).to.be.gt(trustBBefore);
      expect(trustBBefore).to.eq(0n);

      // Settle a sale on A → publisherStakeOnSuccess += min(ccA, ceilingA)
      // = ccA. Cap doesn't bind here because A is under-staked. M22.3 (M6):
      // demand ccA coverage so the credit comes from reservedCoverageWei = ccA.
      const costWeiA = priceSmall * WEI_PER_CENT;
      await contract.connect(signers.bob).buyListing(0n, ccA, { value: costWeiA });
      await contract.connect(signers.bob).approveDelivery(0, 10);

      // B picks up the publisher-wide rn boost. honestyB doesn't saturate
      // because B is priced at $1000 (ceiling much larger than ccA).
      const trustBPreC = await contract.getTrustValue(1n);
      const expectedRnAfterA = ccA;
      const expectedHonestyAfterA = (expectedRnAfterA * 10000n) / (ccB + dtB);
      expect(trustBPreC).to.eq(0n + expectedHonestyAfterA / 2n);

      // Third sub-fixture: listing C at $100, deliberately over-staked.
      // Approve C; assert publisherStakeOnSuccess increment caps at
      // ceilingA, not the full overStake.
      // M22.4 (M-REP): C is Infinite (not One-copy) so it does NOT sell out —
      // its over-stake stays locked, keeping publisherLockedStakeWei high enough
      // that the new reputation DISPLAY cap (min(R_n, publisherLockedStakeWei))
      // does not bite here. This test targets the M6/M-COVER CREDIT cap
      // (reservedCoverageWei = ceilingA at buy); the display cap that fires when
      // a sold-out copy refunds its stake (H4) is covered by the dedicated
      // M-REP farm-then-reclaim / H1 self-deal tests.
      const overStake = ceilingA + 10n ** 14n;
      const argsC = await makeArgs({
        title: ethers.encodeBytes32String("C"),
        priceCentsUSD: priceSmall,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0x33n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, argsC, {
        value: overStake,
      });
      // M22.3 (M6): C is over-staked, but the reserve-or-revert guard caps the
      // grantable floor at coverageCeiling = ceilingA — the buyer cannot reserve
      // more than one slash-worth. So reservedCoverageWei = ceilingA and the
      // success credit caps at ceilingA, exactly as the old min(stake, cap) did.
      await contract.connect(signers.charlie).buyListing(2n, ceilingA, { value: costWeiA });
      await contract.connect(signers.charlie).approveDelivery(1, 10);

      // After C: rn = ccA + ceilingA (cap bounded, NOT ccA + overStake).
      const trustBPostC = await contract.getTrustValue(1n);
      const expectedRnFinal = ccA + ceilingA;
      const expectedHonestyFinal = (expectedRnFinal * 10000n) / (ccB + dtB);
      const cappedHonesty = expectedHonestyFinal > 10000n ? 10000n : expectedHonestyFinal;
      expect(trustBPostC).to.eq(0n + cappedHonesty / 2n);

      // Cap-binding regression: if capWei were the full overStake, rn would
      // be ccA + overStake — the trust value would diverge.
      const wouldBeRnWithoutCap = ccA + overStake;
      const wouldBeHonesty = (wouldBeRnWithoutCap * 10000n) / (ccB + dtB);
      const wouldBeCappedHonesty = wouldBeHonesty > 10000n ? 10000n : wouldBeHonesty;
      const wouldBeTrust = 0n + wouldBeCappedHonesty / 2n;
      expect(trustBPostC).to.not.eq(wouldBeTrust);
    });

    // M22.4 (M-REP): getTrustValue's LIQUID term measures only FREE stake
    // (stakedWei − reservedStakeWei). A still-live escrow that reserved coverage
    // has committed that base to itself, so it must NOT also count as a fresh
    // guarantee for the next buyer. No existing trust assert exercises a live
    // reservation at the getTrustValue call — this is that case.
    it("§M-REP — a live coverage reservation lowers the liquid trust term (freeStake), restored on settle", async () => {
      const priceCents = 100_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const costWei = priceCents * WEI_PER_CENT;

      // Full-staked listing → 100% trust before any buy.
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Free"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0x5a1en,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
      expect(await contract.getTrustValue(0n)).to.eq(10000n);

      // Buyer reserves the FULL coverage (cc+dt); the escrow stays live, so the
      // entire base is committed — freeStake = stakedWei − reservedStakeWei = 0.
      // Liquid term collapses to 0 and there is no settled rep yet ⇒ trust 0.
      await contract.connect(signers.bob).buyListing(0n, cc + dt, { value: costWei });
      expect(await contract.reservedStakeWei(0n)).to.eq(cc + dt);
      expect(await contract.getTrustValue(0n)).to.eq(0n);

      // Settling releases the reservation (freeStake returns) and credits the
      // sale's reputation, so trust recovers to 100%.
      await contract.connect(signers.bob).approveDelivery(0, 10);
      expect(await contract.reservedStakeWei(0n)).to.eq(0n);
      expect(await contract.getTrustValue(0n)).to.eq(10000n);
    });

    // Spec §6 case 2 → H1 self-deal exploit (M22.4). The legacy self-delist
    // branch is gone and the SR1 publisher-wide stake-pool API is removed; what
    // remains exploitable pre-M-REP is the costless farm-then-reclaim: buy a
    // One-copy listing, approve, and the sold-out refund returns the whole
    // stake while the success reputation persists. M-REP neutralises it. M26.1
    // (Finding 4) blocks a SAME-wallet self-buy (SelfPurchase), so the farm
    // routes through a distinct sockpuppet buyer (bob) — the residual
    // second-address sybil vector F4 can't detect on-chain; M-REP still caps
    // the farmed reputation to 0.
    it("§6.2 → H1 self-deal: farm-then-reclaim (sold-out refund) builds NO unbacked reputation", async () => {
      const priceCents = 100_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const costWei = priceCents * WEI_PER_CENT;

      // ABI sanity: the SR1 publisher-wide stake-pool API stays removed.
      // (M22.4 adds `publisherLockedStakeWei`, a DISTINCT per-publisher locked-
      // stake aggregate — not the removed SR1 `publisherLockedStake` pool.)
      const removed = ["depositStake", "withdrawStake", "publisherStake", "escrowLockedStake"];
      const fragmentNames = contract.interface.fragments
        .map((f) => ("name" in f ? (f.name as string) : null))
        .filter((n): n is string => n !== null);
      for (const r of removed) {
        expect(fragmentNames.includes(r), `expected ${r} removed from ABI`).to.eq(false);
      }

      // Step 1 — farm: alice publishes a One-copy listing fully staked (cc+dt);
      // her sockpuppet bob buys it demanding full coverage (reservedCoverageWei
      // = cc+dt) and approves delivery. The sole copy sells out, so
      // `_unlockStake`'s sold-out branch refunds the ENTIRE stake back to alice
      // (H1's full-refund site) while crediting publisherStakeOnSuccess += cc+dt.
      // Net cost ≈ gas (bob is alice's second address).
      const farmArgs = await makeArgs({
        title: ethers.encodeBytes32String("Self"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.One,
        numCopies: 1n,
        clearKey: 0xa11n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, farmArgs, {
        value: cc + dt,
      });
      await contract.connect(signers.bob).buyListing(0n, cc + dt, { value: costWei });
      await contract.connect(signers.bob).approveDelivery(0, 10);

      // The stake came back and the aggregate fell to 0 (M22.4 mutation site).
      expect((await contract.listings(0n)).stakedWei).to.eq(0n);
      expect(await contract.publisherLockedStakeWei(signers.alice.address)).to.eq(0n);

      // Step 2 — leverage: alice publishes a fresh ZERO-stake listing, hoping
      // the farmed reputation makes it look trustworthy. Under M-REP the
      // displayed reputation is capped at min(R_n, publisherLockedStakeWei) =
      // min(cc+dt, 0) = 0, so the listing shows ZERO trust — no costless,
      // unbacked reputation survives.
      const leverageArgs = await makeArgs({
        title: ethers.encodeBytes32String("Leverage"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0xa12n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, leverageArgs);
      expect(await contract.getTrustValue(1n)).to.eq(0n);

      // Regression: WITHOUT the cap the farmed rn = cc+dt saturates the honesty
      // term, lifting a zero-stake listing to 50% trust on reclaimed capital.
      let uncappedHonesty = ((cc + dt) * 10000n) / (cc + dt);
      if (uncappedHonesty > 10000n) uncappedHonesty = 10000n;
      const wouldBeTrust = uncappedHonesty / 2n; // = 5000
      expect(wouldBeTrust).to.eq(5000n);
      expect(await contract.getTrustValue(1n)).to.not.eq(wouldBeTrust);
    });

    // Spec §6 case 4: sold-out residual stake refunds to publisher.
    it("§6.4 — sold-out N-copy with honest settlements refunds residual stake to publisher", async () => {
      const priceCents = 10_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const stake = cc + dt;
      const args = await makeArgs({
        title: ethers.encodeBytes32String("N"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.N,
        numCopies: 2n,
        clearKey: 0x42n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stake,
      });

      const costWei = priceCents * WEI_PER_CENT;
      const ethSigners = await ethers.getSigners();
      const b1 = ethSigners[2];
      const b2 = ethSigners[3];
      await contract.connect(b1).buyListing(0n, 0n, { value: costWei });
      await contract.connect(b2).buyListing(0n, 0n, { value: costWei });

      // Listing is Sold but liveEscrowCount = 2 → no refund yet.
      let listing = await contract.listings(0);
      expect(listing.status).to.eq(ListingStatus.Sold);
      expect(listing.liveEscrowCount).to.eq(2n);
      expect(listing.stakedWei).to.eq(stake);

      await contract.connect(b1).approveDelivery(0, 10);
      // Still one escrow live → still no refund.
      listing = await contract.listings(0);
      expect(listing.liveEscrowCount).to.eq(1n);
      expect(listing.stakedWei).to.eq(stake);

      await contract.connect(b2).approveDelivery(1, 10);
      // All settled → residual stake credited to publisher.
      listing = await contract.listings(0);
      expect(listing.liveEscrowCount).to.eq(0n);
      expect(listing.stakedWei).to.eq(0n);

      const pendingAlice = await contract.getPendingBalance(signers.alice.address);
      // Alice's escrow refunds (costWei each, twice) + sold-out stake refund.
      expect(pendingAlice).to.eq(costWei * 2n + stake);
    });

    // Spec §6 case 7: snapshot stability — the listing's dispute-cost
    // snapshot is what every downstream callsite reads.
    it("§6.7 — dispute slashes / juror payouts read snapshot fields exactly", async () => {
      const priceCents = 50_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const stake = cc + dt;
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Snap"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0x70n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stake,
      });

      const listing = await contract.listings(0);
      // Snapshot fields are populated at create time.
      expect(listing.snapshotCourtCostWei).to.eq(cc);
      expect(listing.snapshotDeterrenceWei).to.eq(dt);

      const costWei = priceCents * WEI_PER_CENT;
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });

      // Buyer raises dispute paying exactly the snapshot total. SR4: tier
      // = Small (v1 fast-lane) is the only accepted tier.
      const totalFee = cc + dt;
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: totalFee });

      // M16.0: admin + ai1 cast buyer ballots; window closes; anyone finalizes.
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 2n, ai1: 2n },
        signers.deployer,
      );

      // SR5: 24h appeal window precedes settlement.
      await time.increase(24 * 60 * 60 + 10);
      await contract.finalizeIfAppealWindowClosed(0);

      // Buyer-wins fully-staked: jurors split cc evenly (2 majority voters
      // → cc/2 each), platform gets dt, buyer refund = cc + dt. Listing
      // stake drained exactly to {fromStakeJurors=cc, fromStakePlatform=dt}.
      const post = await contract.listings(0);
      expect(post.stakedWei).to.eq(0n);

      const adminPending = await contract.getPendingBalance(signers.deployer.address);
      const ai1Pending = await contract.getPendingBalance(signers.ai1.address);
      expect(adminPending).to.eq(cc / 2n);
      expect(ai1Pending).to.eq(cc / 2n);

      const bobPending = await contract.getPendingBalance(signers.bob.address);
      // Buyer received: escrow.amount (costWei) + dispute refund (cc+dt).
      expect(bobPending).to.eq(costWei + cc + dt);
    });

    // Spec §6 case 9: three-way buyer-wins under-staked sub-fixtures.
    describe("§6.9 — buyer-wins, varying publisher stake", () => {
      const priceCents = 100_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const costWei = priceCents * WEI_PER_CENT;

      async function setupAndRule(stakeAtCreate: bigint) {
        const args = await makeArgs({
          title: ethers.encodeBytes32String("9"),
          priceCentsUSD: priceCents,
          copies: NumCopiesCategory.Infinite,
          numCopies: 0n,
          clearKey: 0x90n,
        });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: stakeAtCreate,
        });
        await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
        await contract
          .connect(signers.bob)
          .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: cc + dt });
        const feeBefore = await ethers.provider.getBalance(contractAddress);
        // M16.0: admin + ai1 cast buyer ballots (no gate-balance effect); window
        // closes; anyone finalizes.
        await ruleViaCourt(
          courtContract,
          courtAddress,
          voters,
          0,
          { admin: 2n, ai1: 2n },
          signers.deployer,
        );
        // SR5: defer settlement by 24h appeal window, then finalize.
        await time.increase(24 * 60 * 60 + 10);
        await contract.finalizeIfAppealWindowClosed(0);
        return { feeBefore };
      }

      it("stakedWei = 0 → jurors get cc from buyer; platform 0; buyer net loss = cc", async () => {
        await setupAndRule(0n);
        const post = await contract.listings(0);
        expect(post.stakedWei).to.eq(0n);

        // Jurors made whole (cc/2 each, 2 voters).
        const adminPending = await contract.getPendingBalance(signers.deployer.address);
        const ai1Pending = await contract.getPendingBalance(signers.ai1.address);
        expect(adminPending).to.eq(cc / 2n);
        expect(ai1Pending).to.eq(cc / 2n);

        const bobPending = await contract.getPendingBalance(signers.bob.address);
        // Buyer refund = deterrenceWei only (gap = cc - 0 = cc) + escrow.amount.
        expect(bobPending).to.eq(costWei + dt);

        // Publisher's stake-on-loss did NOT increment because capWei = 0.
        // (We assert this by checking trust value — rn unchanged from baseline 0.)
        // No direct accessor; skip.
      });

      it("stakedWei = cc (partial) → jurors fully from stake; platform 0; buyer refund full", async () => {
        await setupAndRule(cc);
        const post = await contract.listings(0);
        expect(post.stakedWei).to.eq(0n); // drained entirely to jurors

        const adminPending = await contract.getPendingBalance(signers.deployer.address);
        const ai1Pending = await contract.getPendingBalance(signers.ai1.address);
        expect(adminPending).to.eq(cc / 2n);
        expect(ai1Pending).to.eq(cc / 2n);

        const bobPending = await contract.getPendingBalance(signers.bob.address);
        // gap = 0 → buyer refund = cc + dt.
        expect(bobPending).to.eq(costWei + cc + dt);
      });

      it("stakedWei = cc + dt (full) → jurors cc, platform dt, buyer refund full", async () => {
        await setupAndRule(cc + dt);

        const post = await contract.listings(0);
        expect(post.stakedWei).to.eq(0n);

        const adminPending = await contract.getPendingBalance(signers.deployer.address);
        const ai1Pending = await contract.getPendingBalance(signers.ai1.address);
        expect(adminPending).to.eq(cc / 2n);
        expect(ai1Pending).to.eq(cc / 2n);

        const bobPending = await contract.getPendingBalance(signers.bob.address);
        expect(bobPending).to.eq(costWei + cc + dt);

        // Platform delta: ogWithdraw should successfully drain dt.
        // Use ogWithdraw to verify feeStoreBalanceWei == dt.
        const ogBalBefore = await ethers.provider.getBalance(signers.deployer.address);
        const tx = await contract.connect(signers.deployer).ogWithdraw();
        const receipt = await tx.wait();
        const gas = receipt!.gasUsed * receipt!.gasPrice;
        const ogBalAfter = await ethers.provider.getBalance(signers.deployer.address);
        expect(ogBalAfter).to.eq(ogBalBefore + dt - gas);
      });
    });

    // Spec §6 case 10 (non-delist subset): concurrent escrow counter +
    // mixed settlement refund accounting.
    it("§6.10 (non-delist subset) — liveEscrowCount tracks concurrent escrows; final refund = stake - slashes", async () => {
      const priceCents = 10_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const stake = (cc + dt) * 3n; // enough to back all three with margin
      const args = await makeArgs({
        title: ethers.encodeBytes32String("10"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.N,
        numCopies: 3n,
        clearKey: 0x10n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stake,
      });

      const ethSigners = await ethers.getSigners();
      const b1 = ethSigners[2];
      const b2 = ethSigners[3];
      const b3 = ethSigners[4];
      const costWei = priceCents * WEI_PER_CENT;

      // Three buyers — listing sells out.
      await contract.connect(b1).buyListing(0n, 0n, { value: costWei });
      await contract.connect(b2).buyListing(0n, 0n, { value: costWei });
      await contract.connect(b3).buyListing(0n, 0n, { value: costWei });

      let listing = await contract.listings(0);
      expect(listing.liveEscrowCount).to.eq(3n);
      expect(listing.stakedWei).to.eq(stake);
      expect(listing.status).to.eq(ListingStatus.Sold);

      // Raise both disputes BEFORE advancing time past the 24h window.
      await contract
        .connect(b1)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: cc + dt });
      await contract
        .connect(b2)
        .raiseDispute(1, CourtTier.Small, "ar://evidence", { value: cc + dt });

      // M16.0: two concurrent disputes share one vote window, so we can't use
      // the single-dispute `ruleViaCourt` (it time-travels per call). Cast all
      // ballots first — dispute 0 buyer-wins (b1), dispute 1 seller-wins (b2).
      await castVoteViaProxy(courtContract, courtAddress, voters.admin, 0, 2n);
      await castVoteViaProxy(courtContract, courtAddress, voters.ai1, 0, 2n);
      await castVoteViaProxy(courtContract, courtAddress, voters.admin, 1, 1n);
      await castVoteViaProxy(courtContract, courtAddress, voters.ai1, 1, 1n);

      // Advance past the shared 24h vote deadline, then publicly finalize both.
      // SR5 verdicts hold in AwaitingFinalization; drain happens at
      // finalizeIfAppealWindowClosed after the 24h appeal window.
      await time.increase(24 * 60 * 60 + 10);
      await courtContract.connect(signers.deployer).requestFinalize(0);
      await finalizeDispute(courtContract, voters, 0, signers.deployer);
      await courtContract.connect(signers.deployer).requestFinalize(1);
      await finalizeDispute(courtContract, voters, 1, signers.deployer);

      // 24h appeal window for both verdicts, then finalize both escrows.
      await time.increase(24 * 60 * 60 + 10);
      await contract.finalizeIfAppealWindowClosed(0);
      listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(stake - (cc + dt));
      expect(listing.liveEscrowCount).to.eq(2n);

      await contract.finalizeIfAppealWindowClosed(1);
      listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(stake - (cc + dt));
      expect(listing.liveEscrowCount).to.eq(1n);

      // b3 honestly approves (no dispute, no timing constraint).
      await contract.connect(b3).approveDelivery(2, 10);

      // Final: sold-out + liveEscrowCount=0 → residual refund to publisher.
      listing = await contract.listings(0);
      expect(listing.liveEscrowCount).to.eq(0n);
      expect(listing.stakedWei).to.eq(0n);

      const pendingAlice = await contract.getPendingBalance(signers.alice.address);
      // Successful escrows (b2 dispute seller-wins + b3 approve) credit
      // costWei each. The b1 buyer-wins drained costWei to b1, so alice
      // does NOT receive its escrow.amount. Plus residual stake refund.
      const residual = stake - (cc + dt);
      expect(pendingAlice).to.eq(costWei * 2n + residual);
    });

    // Spec §6 case 3: delistListing access control + liveEscrowCount gate.
    it("§6.3 — delistListing reverts NotPublisher / HasLiveEscrows; happy path refunds to proxy", async () => {
      const ethSigners = await ethers.getSigners();
      // Bob's burner — distinct from aliceBurner (ethSigners[15]); indices
      // 16+ are unallocated by the other test fixtures.
      const bobBurner = ethSigners[16];
      const { proxy: bobProxy } = await setupBurnerProxy(registry, factory, signers.bob, bobBurner);

      const priceCents = 10_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const stake = cc + dt;

      const args = await makeArgs({
        title: ethers.encodeBytes32String("Delist"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0xd3n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stake,
      });

      // (a) Non-publisher proxy → NotPublisher.
      const delistData = contract.interface.encodeFunctionData("delistListing", [0n]);
      await expect(
        bobProxy
          .connect(bobBurner)
          .executeBatch([{ to: contractAddress, value: 0n, data: delistData }]),
      ).to.be.revertedWithCustomError(contract, "NotPublisher");

      // (b) With one outstanding escrow, alice's proxy → HasLiveEscrows.
      const costWei = priceCents * WEI_PER_CENT;
      await contract.connect(signers.charlie).buyListing(0n, 0n, { value: costWei });
      await expect(
        aliceProxy
          .connect(signers.aliceBurner)
          .executeBatch([{ to: contractAddress, value: 0n, data: delistData }]),
      ).to.be.revertedWithCustomError(contract, "HasLiveEscrows");

      // Settle the escrow honestly so liveEscrowCount returns to 0.
      await contract.connect(signers.charlie).approveDelivery(0, 10);
      let listing = await contract.listings(0);
      expect(listing.liveEscrowCount).to.eq(0n);

      // (c) Happy path: refund lands on the proxy directly (the one
      // wallet-only-payout-invariant exception that enables the bundled
      // delist+create flow per spec §3.2.1).
      const proxyBalBefore = await ethers.provider.getBalance(aliceProxyAddr);
      await aliceProxy
        .connect(signers.aliceBurner)
        .executeBatch([{ to: contractAddress, value: 0n, data: delistData }]);
      const proxyBalAfter = await ethers.provider.getBalance(aliceProxyAddr);
      expect(proxyBalAfter - proxyBalBefore).to.eq(stake);

      listing = await contract.listings(0);
      expect(listing.status).to.eq(ListingStatus.Delisted);
      expect(listing.stakedWei).to.eq(0n);

      // Linked-list moved to the delisted sentinel.
      const [delisted] = await contract.getListings(SENTINEL_DELISTED_IDX, 5, false);
      expect(delisted.length).to.eq(1);
      const [unsold] = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      expect(unsold.length).to.eq(0);
    });

    // Spec §6 case 5: bundled delist + create via BurnerProxy.executeBatch.
    it("§6.5 — bundled delist+relist atomically replaces stake; excess lands in proxy", async () => {
      const priceCents = 10_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const oldStake = cc;
      const newStake = cc + dt;
      const extraExcess = 12_345n;

      // Original listing — single copy so the new listing's idx is 1.
      const argsOld = await makeArgs({
        title: ethers.encodeBytes32String("Old"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.One,
        numCopies: 1n,
        clearKey: 0x51n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, argsOld, {
        value: oldStake,
      });

      // Bundle: delistListing(0) + createListing(new) with sub-call value =
      // newStake. Outer msg.value = (newStake - oldStake) + extraExcess so
      // the proxy retains exactly extraExcess after the create draws newStake.
      const argsNew = await makeArgs({
        title: ethers.encodeBytes32String("New"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.One,
        numCopies: 1n,
        clearKey: 0x52n,
      });
      const delistData = contract.interface.encodeFunctionData("delistListing", [0n]);
      const createData = contract.interface.encodeFunctionData("createListing", argsNew);
      const outerValue = newStake - oldStake + extraExcess;

      const proxyBalBefore = await ethers.provider.getBalance(aliceProxyAddr);
      await aliceProxy.connect(signers.aliceBurner).executeBatch(
        [
          { to: contractAddress, value: 0n, data: delistData },
          { to: contractAddress, value: newStake, data: createData },
        ],
        { value: outerValue },
      );
      const proxyBalAfter = await ethers.provider.getBalance(aliceProxyAddr);

      const oldListing = await contract.listings(0);
      expect(oldListing.status).to.eq(ListingStatus.Delisted);
      expect(oldListing.stakedWei).to.eq(0n);

      const newListing = await contract.listings(1);
      expect(newListing.status).to.eq(ListingStatus.Active);
      expect(newListing.stakedWei).to.eq(newStake);

      // Net proxy delta = extraExcess (refund of oldStake + outer msg.value -
      // newStake consumed by create).
      expect(proxyBalAfter - proxyBalBefore).to.eq(extraExcess);
    });

    // Spec §6 case 6 (SR2 scope — sentinel-promotion is SR3): anyone can
    // topUpStake; Active-only gate.
    it("§6.6 — topUpStake adds msg.value from any caller; Active-only", async () => {
      const priceCents = 10_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const initialStake = cc;

      const args = await makeArgs({
        title: ethers.encodeBytes32String("Top"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0x60n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: initialStake,
      });

      // Arbitrary caller #1 (bob — not publisher) tops up.
      await contract.connect(signers.bob).topUpStake(0n, { value: dt });
      let listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(initialStake + dt);

      // Arbitrary caller #2 (charlie) tops up again.
      const extra = 10n ** 14n;
      await contract.connect(signers.charlie).topUpStake(0n, { value: extra });
      listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(initialStake + dt + extra);

      // Active-only: sell out a One-copy listing and confirm topUp reverts.
      const argsOne = await makeArgs({
        title: ethers.encodeBytes32String("One"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.One,
        numCopies: 1n,
        clearKey: 0x61n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, argsOne, {
        value: initialStake,
      });
      const costWei = priceCents * WEI_PER_CENT;
      await contract.connect(signers.bob).buyListing(1n, 0n, { value: costWei });
      await expect(
        contract.connect(signers.charlie).topUpStake(1n, { value: 1n }),
      ).to.be.revertedWithCustomError(contract, "ListingIsSoldOut");
    });

    // Spec §6 case 8: spam-tier routing. Under-staked listings land in
    // sentinel 3 (STAKE_REDESIGN_SPEC.md §3.4); the main feed
    // `getListings(0, …)` does not surface them. A `topUpStake` that crosses
    // the perfect-trust threshold promotes the node out of sentinel 3.
    it("§6.8 — under-staked routing + topUp promotion to sentinel 0", async () => {
      const priceCents = 10_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const threshold = cc + dt;

      // Fully-staked listing — must land in sentinel 0.
      const argsFull = await makeArgs({
        title: ethers.encodeBytes32String("Full"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0x81n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, argsFull, {
        value: threshold,
      });

      // Zero-staked listing — must land in sentinel 3.
      const argsSpam = await makeArgs({
        title: ethers.encodeBytes32String("Spam"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0x82n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, argsSpam);

      // Default feed: only the fully-staked listing.
      {
        const [unsold, unsoldIdxs] = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
        expect(unsold.length).to.eq(1);
        expect(unsoldIdxs[0]).to.eq(0n);
        const [underStaked, underStakedIdxs] = await contract.getListings(
          SENTINEL_UNDERSTAKED_IDX,
          5,
          false,
        );
        expect(underStaked.length).to.eq(1);
        expect(underStakedIdxs[0]).to.eq(1n);
      }

      // Partial top-up below the threshold leaves the listing in sentinel 3.
      await contract.connect(signers.bob).topUpStake(1n, { value: cc });
      {
        const [unsold] = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
        expect(unsold.length).to.eq(1);
        const [underStaked, underStakedIdxs] = await contract.getListings(
          SENTINEL_UNDERSTAKED_IDX,
          5,
          false,
        );
        expect(underStaked.length).to.eq(1);
        expect(underStakedIdxs[0]).to.eq(1n);
        const listing = await contract.listings(1);
        expect(listing.stakedWei).to.eq(cc);
      }

      // Second top-up crosses the threshold → promotion to sentinel 0.
      await contract.connect(signers.charlie).topUpStake(1n, { value: dt });
      {
        const [unsold, unsoldIdxs] = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
        expect(unsold.length).to.eq(2);
        // Linked-list order: fully-staked listing (idx 0) was appended first;
        // the promoted listing (idx 1) is now the unsold tail.
        expect(unsoldIdxs[0]).to.eq(0n);
        expect(unsoldIdxs[1]).to.eq(1n);
        const [underStaked] = await contract.getListings(SENTINEL_UNDERSTAKED_IDX, 5, false);
        expect(underStaked.length).to.eq(0);
        const listing = await contract.listings(1);
        expect(listing.stakedWei).to.eq(threshold);
      }

      // Subsequent top-ups on the already-promoted listing must not re-call
      // moveToFullyStaked (would revert ListingNodeWrongList).
      await expect(contract.connect(signers.bob).topUpStake(1n, { value: 1n })).to.not.be.reverted;
    });

    // Spec §6 case 10 partial-sale sub-fixture: N-copy with unsold copies
    // remaining, all escrows settled, liveEscrowCount == 0 and status still
    // Active. delistListing succeeds and the gate is the liveEscrowCount,
    // not the numCopies / status.
    it("§6.10 (partial-sale sub-fixture) — delistListing on partially-sold Active listing refunds residual stake", async () => {
      const priceCents = 10_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const stake = cc + dt;

      const args = await makeArgs({
        title: ethers.encodeBytes32String("5"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.N,
        numCopies: 5n,
        clearKey: 0xa0n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stake,
      });

      const ethSigners = await ethers.getSigners();
      const b1 = ethSigners[2];
      const b2 = ethSigners[3];
      const b3 = ethSigners[4];
      const costWei = priceCents * WEI_PER_CENT;

      await contract.connect(b1).buyListing(0n, 0n, { value: costWei });
      await contract.connect(b2).buyListing(0n, 0n, { value: costWei });
      await contract.connect(b3).buyListing(0n, 0n, { value: costWei });

      await contract.connect(b1).approveDelivery(0, 10);
      await contract.connect(b2).approveDelivery(1, 10);
      await contract.connect(b3).approveDelivery(2, 10);

      let listing = await contract.listings(0);
      expect(listing.liveEscrowCount).to.eq(0n);
      expect(listing.status).to.eq(ListingStatus.Active); // 2 copies left
      expect(listing.numCopies).to.eq(2n);
      expect(listing.stakedWei).to.eq(stake);

      const delistData = contract.interface.encodeFunctionData("delistListing", [0n]);
      const proxyBalBefore = await ethers.provider.getBalance(aliceProxyAddr);
      await aliceProxy
        .connect(signers.aliceBurner)
        .executeBatch([{ to: contractAddress, value: 0n, data: delistData }]);
      const proxyBalAfter = await ethers.provider.getBalance(aliceProxyAddr);
      expect(proxyBalAfter - proxyBalBefore).to.eq(stake);

      listing = await contract.listings(0);
      expect(listing.status).to.eq(ListingStatus.Delisted);
      expect(listing.stakedWei).to.eq(0n);

      // Subsequent buyListing reverts ListingIsSoldOut.
      const newBuyer = ethSigners[5];
      await expect(
        contract.connect(newBuyer).buyListing(0n, 0n, { value: costWei }),
      ).to.be.revertedWithCustomError(contract, "ListingIsSoldOut");
    });
  });

  describe("M26.1 — cheap snapshot (F5) + self-purchase (F4) + appeal window (F7)", () => {
    // ── Finding 5: scale-then-divide the create-time snapshot ──
    it("Finding 5: a sub-$0.34 listing snapshots non-zero courtCost/deterrence (was 0 pre-fix)", async () => {
      const priceCents = 5n; // $0.05 — below the $0.34 court-cost / $0.10 deterrence truncation thresholds.
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const args = await makeArgs({
        title: ethers.encodeBytes32String("Cheap"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0xc5n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
      const listing = await contract.listings(0);
      // Post-fix the percentage components survive; pre-fix both truncated to 0.
      expect(listing.snapshotDeterrenceWei).to.eq(dt);
      expect(listing.snapshotDeterrenceWei).to.be.gt(0n);
      expect(listing.snapshotCourtCostWei).to.eq(cc);
      // The 3% court-cost component is non-zero on top of the flat base floor.
      expect(listing.snapshotCourtCostWei).to.be.gt(BASE_COURT_COST_WEI);
      // Regression witness: the old divide-before-scale form yields 0 here.
      expect((priceCents * 10n) / 100n).to.eq(0n);
      expect((priceCents * 3n) / 100n).to.eq(0n);
    });

    // ── Finding 4: publisher self-purchase guard ──
    it("Finding 4: a publisher self-buy reverts SelfPurchase; a distinct buyer still succeeds", async () => {
      const priceCents = 100_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const costWei = priceCents * WEI_PER_CENT;
      const args = await makeArgs({
        title: ethers.encodeBytes32String("SelfF4"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0xf4n,
      });
      // alice publishes via her proxy → listing.publisher == alice.
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
      expect((await contract.listings(0)).publisher).to.eq(signers.alice.address);
      // alice buying her own listing from the same wallet is rejected at the door.
      await expect(
        contract.connect(signers.alice).buyListing.staticCall(0n, 0n, { value: costWei }),
      ).to.be.revertedWithCustomError(contract, "SelfPurchase");
      // Control: a distinct buyer (bob) still buys.
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      expect(await contract.buyerToBlockNumberAtSale(0n, signers.bob.address)).to.not.eq(0n);
    });

    // ── Finding 7: appeal window at block.timestamp == retrialDeadline ──
    // Drive a round-0 (non-terminal) buyer-wins majority verdict → escrow
    // AwaitingFinalization, retrialDeadline = verdict + appealWindow (> 0).
    async function driveRound0BuyerWins(): Promise<bigint> {
      const priceCents = 100_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const costWei = priceCents * WEI_PER_CENT;
      const args = await makeArgs({
        title: ethers.encodeBytes32String("F7"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey: 0xf7n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: cc + dt });
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 2n, ai1: 2n },
        signers.deployer,
      );
      const deadline = (await contract.getEscrow(0n)).retrialDeadline;
      expect(deadline).to.be.gt(0n); // a non-terminal round set a real window
      return deadline;
    }

    it("Finding 7: appeal reverts AppealWindowClosed at block.timestamp == retrialDeadline", async () => {
      const deadline = await driveRound0BuyerWins();
      // Pin the latest block to exactly the deadline instant.
      await time.setNextBlockTimestamp(Number(deadline));
      await mine();
      await expect(
        contract.connect(signers.bob).appeal.staticCall(0n, CourtTier.Small),
      ).to.be.revertedWithCustomError(contract, "AppealWindowClosed");
    });

    it("Finding 7: the finalizer proceeds at block.timestamp == retrialDeadline", async () => {
      const deadline = await driveRound0BuyerWins();
      // finalize mines AT the deadline: the `<` guard (block.timestamp <
      // retrialDeadline) is false, so it settles instead of reverting — the
      // finalizer deterministically wins the deadline instant.
      await time.setNextBlockTimestamp(Number(deadline));
      await contract.finalizeIfAppealWindowClosed(0n);
      expect((await contract.listings(0)).stakedWei).to.eq(0n); // buyer-wins fully-staked → drained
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
        contract.connect(signers.bob).buyListing(0n, 0n, { value: 100n }),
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

    let courtCostWei: bigint;
    let deterrenceWei: bigint;

    beforeEach(async () => {
      courtCostWei = courtCostWeiFor(priceCents);
      deterrenceWei = deterrenceWeiFor(priceCents);

      const args = await makeArgs({
        title,
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        releaseStrategy: ReleaseStrategy.SoftFinality,
        numCopies: 0n,
        clearKey: 0xdeadbeefn,
      });
      // Stake at create time covers full perfect-trust.
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: courtCostWei + deterrenceWei,
      });
    });

    it("F_L_i = 0: full price routes to escrow (no fee deduction)", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      const escrow = await contract.getEscrow(0);
      expect(escrow.amount).to.eq(costWei);
      expect(escrow.status).to.eq(EscrowStatus.AwaitingBuyerDecision);
    });

    it("approveDelivery decrements liveEscrowCount (stake stays on Infinite listing)", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      let listing = await contract.listings(0);
      expect(listing.liveEscrowCount).to.eq(1n);

      await contract.connect(signers.bob).approveDelivery(0, 10);
      listing = await contract.listings(0);
      expect(listing.liveEscrowCount).to.eq(0n);
      // Infinite listing stays Active — no sold-out refund yet.
      expect(listing.status).to.eq(ListingStatus.Active);
      expect(listing.stakedWei).to.eq(courtCostWei + deterrenceWei);
    });

    it("Happy path: buyer approves → seller withdraws full costWei (no fee)", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await contract.connect(signers.bob).approveDelivery(0, 10);
      const pending = await contract.getPendingBalance(signers.alice.address);
      expect(pending).to.eq(costWei);

      const balBefore = await ethers.provider.getBalance(signers.alice.address);
      const tx = await contract.connect(signers.alice).withdrawFromEscrow();
      const receipt = await tx.wait();
      const gas = receipt!.gasUsed * receipt!.gasPrice;
      const balAfter = await ethers.provider.getBalance(signers.alice.address);
      expect(balAfter).to.eq(balBefore + costWei - gas);
    });

    it("Challenge period timeout: seller claims; stake untouched on Infinite", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await time.increase(24 * 60 * 60 + 120);
      await contract.connect(signers.alice).claimPassedDeadline(0);

      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.ChallengePeriodEnded);

      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(courtCostWei + deterrenceWei);
      expect(listing.liveEscrowCount).to.eq(0n);
    });

    it("Dispute → buyer wins: stake slashed; payouts symmetric (game-theory.md)", async () => {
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

      // SR5: 24h appeal window precedes settlement.
      await time.increase(24 * 60 * 60 + 10);
      await contract.finalizeIfAppealWindowClosed(0);

      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.DisputeEndedBuyerWon);

      // Fully-staked → gap = 0; buyer refund = full courtCost + deterrence.
      const pendingBob = await contract.getPendingBalance(signers.bob.address);
      expect(pendingBob).to.eq(costWei + courtCostWei + deterrenceWei);

      // Listing stake drained to jurors + platform (cc + dt total).
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(0n);

      // Jurors split courtCost evenly (2 majority voters → cc/2 each).
      const adminPending = await contract.getPendingBalance(signers.deployer.address);
      const ai1Pending = await contract.getPendingBalance(signers.ai1.address);
      expect(adminPending).to.eq(courtCostWei / 2n);
      expect(ai1Pending).to.eq(courtCostWei / 2n);
    });

    // M23.2: a dispute must carry a stated claim (ERC-1497 evidence URI).
    it("raiseDispute with empty evidenceURI reverts EmptyEvidence (checked first)", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      // Empty evidence reverts EmptyEvidence even with zero value — the require
      // is the very first statement, before the InsufficientFunds funds check
      // (a 0-value raise would otherwise revert InsufficientFunds).
      await expect(
        contract.connect(signers.bob).raiseDispute(0, CourtTier.Small, "", { value: 0 }),
      ).to.be.revertedWithCustomError(contract, "EmptyEvidence");
    });

    it("raiseDispute emits Evidence(court, escrowId, buyer, uri) atomically with Dispute", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      const totalCost = courtCostWei + deterrenceWei;
      const uri = "ar://claim-evidence";
      const tx = contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, uri, { value: totalCost });
      // The same tx emits both Dispute and the ERC-1497 Evidence; escrowId 0 is
      // the indexed _evidenceGroupID (matching the Dispute group id), msg.sender
      // (bob, the buyer) the _party, and `courtAddress` the gate's arbitrator.
      await expect(tx)
        .to.emit(contract, "Evidence")
        .withArgs(courtAddress, 0n, signers.bob.address, uri);
      await expect(tx).to.emit(contract, "Dispute");
    });

    it("Finalization is permissionless: a non-admin drives the full finalize (M16.0)", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      const totalCost = courtCostWei + deterrenceWei;
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: totalCost });

      // M16.0 replaced the admin-gated `executeRuling` with the permissionless
      // public-decryption `finalize`. admin + ai1 cast buyer ballots, then
      // alice (publisher — neither admin nor a juror) drives requestFinalize →
      // publicDecrypt → finalize, and the ruling executes.
      await castVoteViaProxy(courtContract, courtAddress, voters.admin, 0, 2n);
      await castVoteViaProxy(courtContract, courtAddress, voters.ai1, 0, 2n);
      await time.increase(24 * 60 * 60 + 10);
      await courtContract.connect(signers.alice).requestFinalize(0);
      await expect(finalizeDispute(courtContract, voters, 0, signers.alice))
        .to.emit(courtContract, "RulingExecuted")
        .withArgs(0n, 2n, 0n);
      expect(await courtContract.currentRuling(0)).to.eq(2n);
    });

    it("OG can withdraw platform fees from dispute deterrence (not from successful sales)", async () => {
      // Successful sale — no platform revenue.
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await contract.connect(signers.bob).approveDelivery(0, 10);
      await expect(contract.connect(signers.deployer).ogWithdraw()).to.be.revertedWithCustomError(
        contract,
        "FeeBalanceIs0",
      );

      // Seller-wins dispute — platform gets deterrenceWei from the buyer.
      await contract.connect(signers.charlie).buyListing(0n, 0n, { value: costWei });
      const totalCost = courtCostWei + deterrenceWei;
      await contract
        .connect(signers.charlie)
        .raiseDispute(1, CourtTier.Small, "ar://evidence", { value: totalCost });
      // M16.0: admin + ai1 cast seller ballots; window closes; anyone
      // finalizes. charlie's dispute on escrow 1 is the first dispute → id 0.
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 1n, ai1: 1n },
        signers.deployer,
      );

      // SR5: 24h appeal window precedes settlement.
      await time.increase(24 * 60 * 60 + 10);
      await contract.finalizeIfAppealWindowClosed(1);

      const ogBalBefore = await ethers.provider.getBalance(signers.deployer.address);
      const tx = await contract.connect(signers.deployer).ogWithdraw();
      const receipt = await tx.wait();
      const gas = receipt!.gasUsed * receipt!.gasPrice;
      const ogBalAfter = await ethers.provider.getBalance(signers.deployer.address);
      expect(ogBalAfter).to.eq(ogBalBefore + deterrenceWei - gas);
    });

    it("Non-OG cannot call ogWithdraw", async () => {
      // Asserted via staticCall (eth_call), not a tx: under coverage
      // instrumentation the shifted bytecode offsets tip this inlined-`isOg`
      // NotOg revert into @fhevm/hardhat-plugin@0.4.2's undecodable zone, so a tx
      // assert crashes the coverage run ("Fhevm assertion failed", FhevmProvider-
      // Extender._handleEthSendTransaction) even though it passes un-instrumented.
      // eth_call isn't intercepted by the plugin, so it decodes NotOg normally —
      // this lets the coverage CI step drop continue-on-error (M22.8). Semantics
      // preserved (the modifier reverts first); Sepolia decodes from the ABI.
      await expect(
        contract.connect(signers.alice).ogWithdraw.staticCall(),
      ).to.be.revertedWithCustomError(contract, "NotOg");
    });

    it("Buyer cannot buy the same listing twice", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await expect(
        contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei }),
      ).to.be.revertedWithCustomError(contract, "SenderAlreadyBoughtIt");
    });

    it("Non-buyer cannot approveDelivery / raiseDispute", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await expect(
        contract.connect(signers.charlie).approveDelivery(0, 10),
      ).to.be.revertedWithCustomError(
        EscrowLib__factory.connect(contractAddress, signers.deployer),
        "OnlyBuyer",
      );

      const totalCost = courtCostWei + deterrenceWei;
      await expect(
        contract
          .connect(signers.charlie)
          .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: totalCost }),
      ).to.be.revertedWithCustomError(
        EscrowLib__factory.connect(contractAddress, signers.deployer),
        "OnlyBuyer",
      );
    });

    it("Cannot claim before deadline", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await expect(
        contract.connect(signers.alice).claimPassedDeadline(0),
      ).to.be.revertedWithCustomError(
        EscrowLib__factory.connect(contractAddress, signers.deployer),
        "DisputeWindowStillOpen",
      );
    });

    it("Cannot raise dispute after deadline", async () => {
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      // SR4: dispute-raise window flat 24h.
      await time.increase(24 * 60 * 60 + 120);
      const totalCost = courtCostWei + deterrenceWei;
      await expect(
        contract
          .connect(signers.bob)
          .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: totalCost }),
      ).to.be.revertedWithCustomError(
        EscrowLib__factory.connect(contractAddress, signers.deployer),
        "DisputeWindowClosed",
      );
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
      ).to.be.revertedWithCustomError(
        EscrowLib__factory.connect(contractAddress, signers.deployer),
        "NoFundsToWithdraw",
      );
    });

    it("Seller cannot withdraw escrow that belongs to buyer", async () => {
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

      await expect(
        contract.connect(signers.alice).withdrawFromEscrow(),
      ).to.be.revertedWithCustomError(
        EscrowLib__factory.connect(contractAddress, signers.deployer),
        "NoFundsToWithdraw",
      );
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
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: 10_00n * WEI_PER_CENT });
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

    // The index the next `createListing` will receive (= current `listings.length`).
    // M24.6: `listings.length` lives at gate storage slot 2 — it was slot 1 until
    // S3 appended `uint64[4] sentinelLengths` to DoublyLinkedListingsLib.List,
    // growing the slot-0 `linkedListings` member from one slot to two. Probed
    // before creating so the value is the new listing's idx.
    async function nextListingIdx(): Promise<bigint> {
      return BigInt(await ethers.provider.getStorage(contractAddress, 2));
    }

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

      const newListingIdx = await nextListingIdx();

      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

      await contract
        .connect(signers.bob)
        .buyListing(newListingIdx, 0n, { value: 10_00n * WEI_PER_CENT });

      await expect(
        contract.connect(signers.bob).allowBuyerToAccess(newListingIdx),
      ).to.be.revertedWithCustomError(contract, "AlreadyReleased");
    });

    it("SafeFinality requires 5+ blocks", async () => {
      await contract
        .connect(signers.bob)
        .buyListing(listingIdx, 0n, { value: 10_00n * WEI_PER_CENT });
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

      const currentLength = await nextListingIdx();

      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args);

      await contract
        .connect(signers.bob)
        .buyListing(currentLength, 0n, { value: 10_00n * WEI_PER_CENT });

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
      await contract
        .connect(signers.bob)
        .buyListing(listingIdx, 0n, { value: 10_00n * WEI_PER_CENT });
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
      // Post-SR3 routing: under-funded listings land in sentinel 3, not 0.
      // This suite asserts default-feed (sentinel 0) traversal, so the
      // listings must be funded at or above the perfect-trust threshold.
      const priceCents = 10_00n;
      const fullStake = courtCostWeiFor(priceCents) + deterrenceWeiFor(priceCents);
      for (let i = 0; i < 3; i++) {
        const args = await makeArgs({
          title: ethers.encodeBytes32String(`Listing ${i}`),
          priceCentsUSD: priceCents,
          copies: NumCopiesCategory.One,
          releaseStrategy: ReleaseStrategy.SoftFinality,
          numCopies: 1n,
          clearKey: 0x1n,
        });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: fullStake,
        });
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
      await contract.connect(signers.bob).buyListing(1n, 0n, { value: 10_00n * WEI_PER_CENT });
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
        .buyListing(targetIdx, 0n, { value: 10_00n * WEI_PER_CENT });

      const bought = await contract.listings(targetIdx);
      expect(bought.status).to.eq(ListingStatus.Sold);
    });
  });

  // ==================== B0 — indexer-friendly events ====================
  // Each test asserts a new event fires with correct, correctly-indexed args
  // (per the contracts testing philosophy: test intended behaviour). Sale +
  // stake + settlement events are gate-level; `EscrowCompleted` is an EscrowLib
  // event emitted from the gate's address, asserted via the EscrowLib interface
  // attached to that address (`EscrowLib__factory.connect(gate, …)`).
  describe("B0 — indexer-friendly events", () => {
    const price = 100_00n;
    const cc = courtCostWeiFor(price);
    const dt = deterrenceWeiFor(price);
    const costWei = price * WEI_PER_CENT;

    it("buyListing emits CopyPurchased + ListingSold on a sold-out 1-copy listing", async () => {
      const args = await makeArgs({ priceCentsUSD: price, copies: NumCopiesCategory.One });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
      const tx = await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await expect(tx).to.emit(contract, "CopyPurchased").withArgs(signers.bob.address, 0n, 0n);
      await expect(tx).to.emit(contract, "ListingSold").withArgs(0n);
    });

    it("createListing emits StakedAtCreate with the resolved wallet + banked stake", async () => {
      const args = await makeArgs({ priceCentsUSD: price });
      await expect(
        createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, { value: cc + dt }),
      )
        .to.emit(contract, "StakedAtCreate")
        .withArgs(0n, signers.alice.address, cc + dt);
    });

    it("topUpStake emits StakeToppedUp keyed by msg.sender (any caller)", async () => {
      const args = await makeArgs({
        priceCentsUSD: price,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
      await expect(contract.connect(signers.charlie).topUpStake(0n, { value: 123n }))
        .to.emit(contract, "StakeToppedUp")
        .withArgs(0n, signers.charlie.address, 123n);
    });

    it("delistListing emits ListingDelisted + StakeRefundedOnDelist", async () => {
      const args = await makeArgs({
        priceCentsUSD: price,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
      const delistData = contract.interface.encodeFunctionData("delistListing", [0n]);
      const tx = await aliceProxy
        .connect(signers.aliceBurner)
        .executeBatch([{ to: contractAddress, value: 0n, data: delistData }]);
      await expect(tx).to.emit(contract, "ListingDelisted").withArgs(0n);
      await expect(tx)
        .to.emit(contract, "StakeRefundedOnDelist")
        .withArgs(0n, signers.alice.address, cc + dt);
    });

    it("approveDelivery on a sold-out 1-copy listing emits EscrowCompleted(buyer) + StakeRefundedOnSoldOut", async () => {
      const args = await makeArgs({ priceCentsUSD: price, copies: NumCopiesCategory.One });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      const tx = await contract.connect(signers.bob).approveDelivery(0, 10);
      const escrowLibAt = EscrowLib__factory.connect(contractAddress, signers.deployer);
      await expect(tx)
        .to.emit(escrowLibAt, "EscrowCompleted")
        .withArgs(0n, signers.bob.address, 10);
      await expect(tx)
        .to.emit(contract, "StakeRefundedOnSoldOut")
        .withArgs(0n, signers.alice.address, cc + dt);
    });

    it("claimPassedDeadline emits EscrowCompleted with the buyer + sentinel rating 255", async () => {
      const args = await makeArgs({
        priceCentsUSD: price,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await time.increase(24 * 60 * 60 + 10);
      const escrowLibAt = EscrowLib__factory.connect(contractAddress, signers.deployer);
      await expect(contract.connect(signers.alice).claimPassedDeadline(0))
        .to.emit(escrowLibAt, "EscrowCompleted")
        .withArgs(0n, signers.bob.address, 255);
    });

    /// Drive a court verdict on dispute 0 / escrow 0 of a fresh Infinite
    /// listing, then return the (un-awaited) finalize tx. `ruling` = 2 (buyer)
    /// or 1 (seller); admin + ai1 form the 2-of-3 majority.
    async function disputeAndFinalize(stake: bigint, ruling: 1 | 2) {
      const args = await makeArgs({
        priceCentsUSD: price,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stake,
      });
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: cc + dt });
      // M16.0: admin + ai1 cast ballots for the desired ruling (2 → buyer,
      // 1 → seller); window closes; anyone finalizes via public decryption.
      const votes = ruling === 2 ? { admin: 2n, ai1: 2n } : { admin: 1n, ai1: 1n };
      await ruleViaCourt(courtContract, courtAddress, voters, 0, votes, signers.deployer);
      await time.increase(24 * 60 * 60 + 10);
      return contract.finalizeIfAppealWindowClosed(0);
    }

    it("buyer-wins finalize emits StakeSlashed (fully-staked → cc + dt slashed)", async () => {
      await expect(disputeAndFinalize(cc + dt, 2))
        .to.emit(contract, "StakeSlashed")
        .withArgs(0n, 0n, cc + dt);
    });

    it("buyer-wins finalize emits StakeSlashed with 0 when the publisher was unstaked", async () => {
      await expect(disputeAndFinalize(0n, 2))
        .to.emit(contract, "StakeSlashed")
        .withArgs(0n, 0n, 0n);
    });

    it("seller-wins finalize emits BuyerFeeSlashed (buyer fee cc + dt → jurors + platform)", async () => {
      await expect(disputeAndFinalize(cc + dt, 1))
        .to.emit(contract, "BuyerFeeSlashed")
        .withArgs(0n, 0n, cc + dt);
    });
  });

  // ============ SR3 demote-on-slash — settlement re-homes the DLL node ============
  // A dispute-settlement slash (buyer-wins / appeal-fallback) can drop an
  // Active listing's stakedWei below `snapshotCourtCostWei +
  // snapshotDeterrenceWei` while its node still sits in sentinel 0. Before the
  // `_unlockStake` demote, the next threshold-crossing topUpStake hit
  // moveToFullyStaked's strict `listId == 3` guard and reverted
  // ListingNodeWrongList (0x04cf796f — the live Sepolia crash this regresses).
  describe("SR3 demote-on-slash — slash re-homes the node to sentinel 3", () => {
    const price = 100_00n;
    const cc = courtCostWeiFor(price);
    const dt = deterrenceWeiFor(price);
    const costWei = price * WEI_PER_CENT;
    const threshold = cc + dt;

    /// Publish a fully-staked Infinite listing (idx 0, sentinel 0), buy it
    /// wallet-direct with floor 0, and raise the dispute (dispute 0).
    async function openDisputedListing() {
      const args = await makeArgs({
        priceCentsUSD: price,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: threshold,
      });
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await contract
        .connect(signers.bob)
        .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: cc + dt });
      expect(await contract.sentinelLength(0)).to.eq(1n);
      expect(await contract.sentinelLength(3)).to.eq(0n);
    }

    it("buyer-wins slash below threshold demotes; threshold-crossing topUp re-promotes", async () => {
      await openDisputedListing();
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 2n, ai1: 2n },
        signers.deployer,
      );
      await time.increase(24 * 60 * 60 + 10);
      await contract.finalizeIfAppealWindowClosed(0);

      // Full cc + dt slash on the fully-staked listing; Infinite → still Active.
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(0n);
      expect(listing.status).to.eq(ListingStatus.Active);

      // The settlement demoted the node: default feed empty, sentinel 3 holds it.
      expect(await contract.sentinelLength(0)).to.eq(0n);
      expect(await contract.sentinelLength(3)).to.eq(1n);
      const [unsold] = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      expect(unsold.length).to.eq(0);
      const [underStaked, underStakedIdxs] = await contract.getListings(
        SENTINEL_UNDERSTAKED_IDX,
        5,
        false,
      );
      expect(underStaked.length).to.eq(1);
      expect(underStakedIdxs[0]).to.eq(0n);

      // Partial re-stake below the threshold stays in sentinel 3.
      await contract.connect(signers.charlie).topUpStake(0n, { value: cc });
      expect(await contract.sentinelLength(3)).to.eq(1n);

      // Threshold-crossing top-up succeeds and re-promotes (the live crash).
      await expect(contract.connect(signers.charlie).topUpStake(0n, { value: dt })).to.not.be
        .reverted;
      expect(await contract.sentinelLength(0)).to.eq(1n);
      expect(await contract.sentinelLength(3)).to.eq(0n);
      const [promoted, promotedIdxs] = await contract.getListings(SENTINEL_UNSOLD_IDX, 5, false);
      expect(promoted.length).to.eq(1);
      expect(promotedIdxs[0]).to.eq(0n);
      expect((await contract.listings(0)).stakedWei).to.eq(threshold);
    });

    it("appeal-fallback zeroing the sole escrow's base demotes; topUp re-promotes", async () => {
      await openDisputedListing();
      // Round 0: no majority (1 seller + 1 buyer + abstain) → AwaitingRetrial.
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 1n, ai1: 2n },
        signers.deployer,
      );
      // Buyer tie-appeals wallet-direct (M22.2b), free.
      await contract.connect(signers.bob).appeal(0, CourtTier.Small);
      // Round 1: no majority again → round-1 abandonment is a fallback trigger (H3).
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 1n, ai1: 2n },
        signers.deployer,
      );
      await time.increase(24 * 60 * 60 + 10);
      await contract.executeAppealFallback(0);

      // Sole live escrow → the whole base refunded to the publisher, stake 0.
      const listing = await contract.listings(0);
      expect(listing.stakedWei).to.eq(0n);
      expect(listing.status).to.eq(ListingStatus.Active);
      expect(await contract.sentinelLength(0)).to.eq(0n);
      expect(await contract.sentinelLength(3)).to.eq(1n);

      // Re-staking across the threshold promotes back to the default feed.
      await expect(contract.connect(signers.bob).topUpStake(0n, { value: threshold })).to.not.be
        .reverted;
      expect(await contract.sentinelLength(0)).to.eq(1n);
      expect(await contract.sentinelLength(3)).to.eq(0n);
    });
  });

  // ==================== M21.1 — on-chain getters + flags ====================
  // Bounded, log-independent reads backing M21.2's frontend rewrite: per-buyer
  // escrow index, (listing, buyer) -> escrowId restore, escrow -> disputeId, and
  // the 50/50-fallback flag. `escrowId` is the global EscrowLib counter, so on a
  // fresh per-test deploy the n-th buy across the suite is escrow `n - 1`.
  describe("M21.1 — on-chain getters + flags", () => {
    const price = 100_00n;
    const cc = courtCostWeiFor(price);
    const dt = deterrenceWeiFor(price);
    const costWei = price * WEI_PER_CENT;

    // Publish `n` One-copy listings (idx 0..n-1) from alice's proxy.
    async function publishOneCopyListings(n: number) {
      for (let i = 0; i < n; i++) {
        const args = await makeArgs({
          title: ethers.encodeBytes32String(`L${i}`),
          priceCentsUSD: price,
          copies: NumCopiesCategory.One,
        });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: cc + dt,
        });
      }
    }

    describe("per-buyer escrow index (getBuyerPurchaseCount / getBuyerEscrows)", () => {
      it("count + ordering: tracks a buyer's purchases across listings, append order", async () => {
        await publishOneCopyListings(3);
        expect(await contract.getBuyerPurchaseCount(signers.bob.address)).to.eq(0n);
        await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
        await contract.connect(signers.bob).buyListing(1n, 0n, { value: costWei });
        await contract.connect(signers.bob).buyListing(2n, 0n, { value: costWei });
        expect(await contract.getBuyerPurchaseCount(signers.bob.address)).to.eq(3n);
        expect(
          Array.from(await contract.getBuyerEscrows(signers.bob.address, 0, 10)),
        ).to.deep.equal([0n, 1n, 2n]);
        // A different buyer is independent.
        expect(await contract.getBuyerPurchaseCount(signers.charlie.address)).to.eq(0n);
        // M21.1: buyerToBlockNumberAtSale is now public — readable + nonzero.
        expect(await contract.buyerToBlockNumberAtSale(0n, signers.bob.address)).to.be.gt(0n);
      });

      it("pages via (start, count)", async () => {
        await publishOneCopyListings(3);
        await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
        await contract.connect(signers.bob).buyListing(1n, 0n, { value: costWei });
        await contract.connect(signers.bob).buyListing(2n, 0n, { value: costWei });
        expect(Array.from(await contract.getBuyerEscrows(signers.bob.address, 0, 2))).to.deep.equal(
          [0n, 1n],
        );
        expect(Array.from(await contract.getBuyerEscrows(signers.bob.address, 2, 2))).to.deep.equal(
          [2n],
        );
        expect(Array.from(await contract.getBuyerEscrows(signers.bob.address, 1, 1))).to.deep.equal(
          [1n],
        );
      });

      it("start >= length returns an empty array (no revert)", async () => {
        await publishOneCopyListings(1);
        await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
        expect(Array.from(await contract.getBuyerEscrows(signers.bob.address, 1, 5))).to.deep.equal(
          [],
        );
        expect(
          Array.from(await contract.getBuyerEscrows(signers.bob.address, 99, 5)),
        ).to.deep.equal([]);
        // Buyer with no purchases at all.
        expect(
          Array.from(await contract.getBuyerEscrows(signers.charlie.address, 0, 5)),
        ).to.deep.equal([]);
      });

      it("count == 0 or count > MAX reverts CantFetchMoreEscrowsThan", async () => {
        await expect(
          contract.getBuyerEscrows(signers.bob.address, 0, 0),
        ).to.be.revertedWithCustomError(contract, "CantFetchMoreEscrowsThan");
        await expect(
          contract.getBuyerEscrows(signers.bob.address, 0, 101),
        ).to.be.revertedWithCustomError(contract, "CantFetchMoreEscrowsThan");
      });
    });

    describe("buyerListingEscrowIdPlusOne", () => {
      it("0 before purchase, escrowId+1 after, independent per (listing, buyer)", async () => {
        await publishOneCopyListings(2);
        expect(await contract.buyerListingEscrowIdPlusOne(0n, signers.bob.address)).to.eq(0n);
        await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
        // escrow 0 -> stored 1.
        expect(await contract.buyerListingEscrowIdPlusOne(0n, signers.bob.address)).to.eq(1n);
        // bob did not buy listing 1; charlie did not buy listing 0.
        expect(await contract.buyerListingEscrowIdPlusOne(1n, signers.bob.address)).to.eq(0n);
        expect(await contract.buyerListingEscrowIdPlusOne(0n, signers.charlie.address)).to.eq(0n);
        // charlie buys listing 1 -> escrow 1 -> stored 2, keyed independently.
        await contract.connect(signers.charlie).buyListing(1n, 0n, { value: costWei });
        expect(await contract.buyerListingEscrowIdPlusOne(1n, signers.charlie.address)).to.eq(2n);
      });
    });

    describe("escrowDispute (now public)", () => {
      it("0 before raise, disputeId+1 after", async () => {
        const args = await makeArgs({
          priceCentsUSD: price,
          copies: NumCopiesCategory.Infinite,
          numCopies: 0n,
        });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: cc + dt,
        });
        await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
        expect(await contract.escrowDispute(0)).to.eq(0n);
        await contract
          .connect(signers.bob)
          .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: cc + dt });
        // dispute 0 -> stored 1.
        expect(await contract.escrowDispute(0)).to.eq(1n);
      });
    });

    describe("wasFallback", () => {
      // Drive a court verdict on escrow 0 of a fresh Infinite listing.
      async function disputeAndFinalize(ruling: 1 | 2) {
        const args = await makeArgs({
          priceCentsUSD: price,
          copies: NumCopiesCategory.Infinite,
          numCopies: 0n,
        });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: cc + dt,
        });
        await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
        await contract
          .connect(signers.bob)
          .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: cc + dt });
        const votes = ruling === 2 ? { admin: 2n, ai1: 2n } : { admin: 1n, ai1: 1n };
        await ruleViaCourt(courtContract, courtAddress, voters, 0, votes, signers.deployer);
        await time.increase(24 * 60 * 60 + 10);
        await contract.finalizeIfAppealWindowClosed(0);
      }

      it("false on a buyer-wins settlement", async () => {
        await disputeAndFinalize(2);
        expect(await contract.wasFallback(0)).to.eq(false);
      });

      it("false on a seller-wins settlement", async () => {
        await disputeAndFinalize(1);
        expect(await contract.wasFallback(0)).to.eq(false);
      });
    });
  });

  // ============ M24.6 — per-listing escrow index (S2a) ============
  // Mirrors the M21.1 buyer-side getter tests, but keyed by listing: an
  // Infinite-copy listing lets multiple distinct buyers each buy one copy, so
  // several escrows accumulate against the same listingIdx. `escrowId` is the
  // global EscrowLib counter → the n-th buy on a fresh deploy is escrow `n - 1`.
  describe("M24.6 — per-listing escrow index (getListingEscrowCount / getListingEscrows)", () => {
    const price = 100_00n;
    const cc = courtCostWeiFor(price);
    const dt = deterrenceWeiFor(price);
    const costWei = price * WEI_PER_CENT;

    // Publish one Infinite-copy listing (idx 0) so it never sells out and
    // distinct buyers can each record an escrow against it.
    async function publishInfinite() {
      const args = await makeArgs({
        title: ethers.encodeBytes32String("L0"),
        priceCentsUSD: price,
        copies: NumCopiesCategory.Infinite,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
    }

    async function threeBuyers() {
      const ethSigners = await ethers.getSigners();
      // bob(2), charlie(3), and signer 4 — three distinct buyer EOAs.
      return [signers.bob, signers.charlie, ethSigners[4]];
    }

    it("count + ordering: tracks a listing's escrows in append order", async () => {
      await publishInfinite();
      expect(await contract.getListingEscrowCount(0n)).to.eq(0n);
      for (const b of await threeBuyers()) {
        await contract.connect(b).buyListing(0n, 0n, { value: costWei });
      }
      expect(await contract.getListingEscrowCount(0n)).to.eq(3n);
      expect(Array.from(await contract.getListingEscrows(0n, 0, 10))).to.deep.equal([0n, 1n, 2n]);
      // A listing nobody bought is independent / empty.
      expect(await contract.getListingEscrowCount(1n)).to.eq(0n);
    });

    it("pages via (start, count)", async () => {
      await publishInfinite();
      for (const b of await threeBuyers()) {
        await contract.connect(b).buyListing(0n, 0n, { value: costWei });
      }
      expect(Array.from(await contract.getListingEscrows(0n, 0, 2))).to.deep.equal([0n, 1n]);
      expect(Array.from(await contract.getListingEscrows(0n, 2, 2))).to.deep.equal([2n]);
      expect(Array.from(await contract.getListingEscrows(0n, 1, 1))).to.deep.equal([1n]);
    });

    it("start >= length returns an empty array (no revert)", async () => {
      await publishInfinite();
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      expect(Array.from(await contract.getListingEscrows(0n, 1, 5))).to.deep.equal([]);
      expect(Array.from(await contract.getListingEscrows(0n, 99, 5))).to.deep.equal([]);
      // A listing nobody bought.
      expect(Array.from(await contract.getListingEscrows(1n, 0, 5))).to.deep.equal([]);
    });

    it("count == 0 or count > MAX reverts CantFetchMoreEscrowsThan", async () => {
      await expect(contract.getListingEscrows(0n, 0, 0)).to.be.revertedWithCustomError(
        contract,
        "CantFetchMoreEscrowsThan",
      );
      await expect(contract.getListingEscrows(0n, 0, 101)).to.be.revertedWithCustomError(
        contract,
        "CantFetchMoreEscrowsThan",
      );
    });
  });

  // Ensure the test-only ZERO_IV constant is exercised somewhere so unused-import
  // lints stay clean even if the suite is trimmed in the future.
  it("Sanity: ZERO_IV constant matches 12 zero bytes", () => {
    expect(ZERO_IV).to.eq("0x000000000000000000000000");
  });

  // ==================== M22.0 — security hardening ====================
  // Negative tests for the additive guards (M3/M4/L1/L2). Reverts are asserted
  // via `.staticCall` (not a tx) to sidestep the `@fhevm/hardhat-plugin` tx-path
  // custom-error decode crash. M3/M4/L1/L2 are additive — every existing test in
  // this suite (which buys / raises / tops up extensively) staying green is the
  // no-happy-path-regression assurance.
  describe("M22.0 hardening (M3/M4/L1/L2)", () => {
    // Mirror the on-chain `[MIN, MAX]` ETH-price band (8-decimal USD/ETH).
    const MIN_ETH_PRICE = 100_00000000n; // $100
    const MAX_ETH_PRICE = 1_000_000_00000000n; // $1,000,000

    describe("M3 — one-shot setArbitrator", () => {
      it("second setArbitrator reverts ArbitratorAlreadySet (already wired in deploy)", async () => {
        await expect(
          contract.connect(signers.deployer).setArbitrator.staticCall(signers.alice.address),
        ).to.be.revertedWithCustomError(contract, "ArbitratorAlreadySet");
      });

      it("setArbitrator(0) on a fresh gate reverts InvalidArbitrator", async () => {
        const freshFeed = await deployMockAggregator(signers.deployer);
        const fresh = (await (
          await deployGateFactory(signers.deployer)
        ).deploy(...gateCtorArgs(await freshFeed.getAddress()))) as FHEListingsGate;
        await expect(
          fresh.connect(signers.deployer).setArbitrator.staticCall(ethers.ZeroAddress),
        ).to.be.revertedWithCustomError(fresh, "InvalidArbitrator");
      });

      it("first setArbitrator on a fresh gate succeeds, second reverts", async () => {
        const freshFeed = await deployMockAggregator(signers.deployer);
        const fresh = (await (
          await deployGateFactory(signers.deployer)
        ).deploy(...gateCtorArgs(await freshFeed.getAddress()))) as FHEListingsGate;
        await fresh.connect(signers.deployer).setArbitrator(signers.alice.address);
        await expect(
          fresh.connect(signers.deployer).setArbitrator.staticCall(signers.bob.address),
        ).to.be.revertedWithCustomError(fresh, "ArbitratorAlreadySet");
      });
    });

    // M25.0: the ETH/USD price is now sourced live from a Chainlink
    // `AggregatorV3` feed (the admin `setEthPriceUsd` scalar is gone). The gate
    // validates every read in `_ethPriceUsd8Dec()`: non-positive / unset round
    // → `InvalidPriceFeed`, stale round → `StalePriceFeed`, out-of-band value →
    // `EthPriceOutOfBounds`. Reads are asserted via the `currentEthPriceUsd8Dec`
    // view (clean eth_call) and one `buyListing.staticCall` integration check.
    describe("M25.0 — Chainlink oracle price source", () => {
      // The fixture's `priceFeed` (a MockV3Aggregator) is fresh at $2000.
      const MAX_STALENESS = 6 * 60 * 60; // mirror MAX_PRICE_STALENESS (6h)

      it("currentEthPriceUsd8Dec returns the live feed value within band", async () => {
        expect(await contract.currentEthPriceUsd8Dec()).to.eq(TEST_WINDOWS.ethPriceUsd8Dec);
      });

      it("a stale round (older than MAX_PRICE_STALENESS) reverts StalePriceFeed", async () => {
        // Feed not updated; advance the clock past the staleness window.
        await time.increase(MAX_STALENESS + 100);
        await expect(contract.currentEthPriceUsd8Dec()).to.be.revertedWithCustomError(
          contract,
          "StalePriceFeed",
        );
      });

      it("a fresh re-seed clears the staleness (heartbeat behaviour)", async () => {
        await time.increase(MAX_STALENESS + 100);
        await priceFeed.updateAnswer(3000_00000000n); // updatedAt = now, in band
        expect(await contract.currentEthPriceUsd8Dec()).to.eq(3000_00000000n);
      });

      it("a below-floor feed answer reverts EthPriceOutOfBounds", async () => {
        await priceFeed.updateAnswer(MIN_ETH_PRICE - 1n);
        await expect(contract.currentEthPriceUsd8Dec()).to.be.revertedWithCustomError(
          contract,
          "EthPriceOutOfBounds",
        );
      });

      it("an above-ceiling feed answer reverts EthPriceOutOfBounds", async () => {
        await priceFeed.updateAnswer(MAX_ETH_PRICE + 1n);
        await expect(contract.currentEthPriceUsd8Dec()).to.be.revertedWithCustomError(
          contract,
          "EthPriceOutOfBounds",
        );
      });

      it("a non-positive feed answer reverts InvalidPriceFeed", async () => {
        await priceFeed.updateAnswer(0n);
        await expect(contract.currentEthPriceUsd8Dec()).to.be.revertedWithCustomError(
          contract,
          "InvalidPriceFeed",
        );
      });

      it("buyListing reads the checked feed — a stale feed reverts StalePriceFeed", async () => {
        // Create with a fresh feed, then let it go stale before the buy. The
        // staleness revert fires at the `weiPerCent` read, before any value /
        // sold-out check, so a value-0 staticCall surfaces it cleanly.
        const args = await makeArgs({ priceCentsUSD: 10_00n });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: courtCostWeiFor(10_00n) + deterrenceWeiFor(10_00n),
        });
        await time.increase(MAX_STALENESS + 100);
        await expect(
          contract.connect(signers.bob).buyListing.staticCall(0n, 0n),
        ).to.be.revertedWithCustomError(contract, "StalePriceFeed");
      });

      it("constructor rejects a zero-address feed (InvalidPriceFeed)", async () => {
        const factory = await deployGateFactory(signers.deployer);
        await expect(
          factory.deploy(...gateCtorArgs(ethers.ZeroAddress)),
        ).to.be.revertedWithCustomError(contract, "InvalidPriceFeed");
      });
    });

    describe("L1 — nonReentrant raiseDispute keeps the excess refund working", () => {
      it("raiseDispute with excess msg.value refunds the surplus under the guard", async () => {
        const priceCents = 10_00n;
        const cc = courtCostWeiFor(priceCents);
        const dt = deterrenceWeiFor(priceCents);
        const totalCost = cc + dt;
        const costWei = priceCents * WEI_PER_CENT;

        const args = await makeArgs({ priceCentsUSD: priceCents });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: totalCost,
        });
        await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });

        const excess = 12_345n;
        const balBefore = await ethers.provider.getBalance(signers.bob.address);
        const tx = await contract
          .connect(signers.bob)
          .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: totalCost + excess });
        const receipt = await tx.wait();
        const gas = receipt!.gasUsed * receipt!.gasPrice;
        const balAfter = await ethers.provider.getBalance(signers.bob.address);

        // Net spend = totalCost + gas (the surplus came back), and the dispute
        // exists — the added guard did not break the trailing `.call` refund.
        expect(balBefore - balAfter).to.eq(totalCost + gas);
        expect(await contract.escrowDispute(0)).to.not.eq(0n);
      });
    });

    describe("L2 — SafeCast on narrowing casts", () => {
      /// A throwaway address with a balance above uint128 max, so the value can
      /// be supplied to a `.staticCall` (eth_call) without polluting a fixture
      /// signer's balance.
      async function richCaller() {
        const w = ethers.Wallet.createRandom().connect(ethers.provider);
        await ethers.provider.send("hardhat_setBalance", [w.address, ethers.toBeHex(2n ** 200n)]);
        return w;
      }

      it("topUpStake reverts SafeCast when msg.value > uint128 max", async () => {
        const args = await makeArgs({}); // Active One-copy listing at index 0
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: 1n,
        });
        const rich = await richCaller();
        await expect(
          contract.connect(rich).topUpStake.staticCall(0n, { value: 2n ** 128n }),
        ).to.be.revertedWithCustomError(contract, "SafeCastOverflowedUintDowncast");
      });

      it("buyListing reverts SafeCast when costWei > uint96 max (absurd price)", async () => {
        // priceCentsUSD is uint64; an absurd price pushes costWei past uint96.
        const absurdPrice = 20_000_000_000_000_000n; // 2e16 cents → costWei = 1e29 wei
        const args = await makeArgs({
          priceCentsUSD: absurdPrice,
          copies: NumCopiesCategory.Infinite,
          numCopies: 0n,
          releaseStrategy: ReleaseStrategy.SafeFinality, // skip the buy-time FHE.allow
        });
        await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
          value: 0n,
        });
        const costWei = absurdPrice * WEI_PER_CENT;
        const rich = await richCaller();
        await expect(
          contract.connect(rich).buyListing.staticCall(0n, 0n, { value: costWei }),
        ).to.be.revertedWithCustomError(contract, "SafeCastOverflowedUintDowncast");
      });

      // `uint96(totalCost)` in raiseDispute is unreachable: totalCost ≈
      // 0.13·costWei + base < costWei, so buyListing's `costWei.toUint96()` guard
      // reverts first for any price big enough to overflow it — you cannot own an
      // escrow on such a listing. The SafeCast there is documented defense-in-
      // depth (see the inline comment at the cast site).
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // M22.3 (§M-COVER) — per-escrow coverage reservation + buyListing slippage
  // guard. The buyer's `minCoverageWei` floor is reserved from the listing's
  // free base stake (keyed on the listing, never the buyer), capped at one
  // dispute's slash-worth (cc+dt). Floor-0 opts into shared coverage (no
  // reservation). Reservation releases on every `_unlockStake` terminal.
  // ─────────────────────────────────────────────────────────────────────────
  describe("§M-COVER — coverage reservation + buyer slippage guard (M22.3)", () => {
    const priceCents = 100_00n;
    const cc = courtCostWeiFor(priceCents);
    const dt = deterrenceWeiFor(priceCents);
    const costWei = priceCents * WEI_PER_CENT;
    const full = cc + dt; // one dispute's full slash-worth

    /// Publish an Infinite listing as alice with `stake` banked. Returns its idx.
    async function publish(stake: bigint, clearKey: bigint, price: bigint = priceCents) {
      const args = await makeArgs({
        title: ethers.encodeBytes32String("MC"),
        priceCentsUSD: price,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: stake,
      });
    }

    it("timing-guard: a buy demanding more coverage than free stake reverts (wallet + proxy)", async () => {
      // Listing staked exactly one slash-worth → at most ONE fully-covered slot.
      await publish(full, 0x100n);

      // Buyer 1 (wallet-direct) reserves the full slash-worth → freeStake = 0.
      await contract.connect(signers.bob).buyListing(0n, full, { value: costWei });
      expect(await contract.reservedStakeWei(0n)).to.eq(full);
      expect((await contract.getEscrow(0n)).reservedCoverageWei).to.eq(full);

      // (a) Wallet-direct buyer 2 demanding ANY positive coverage reverts:
      //     grantable = min(freeStake=0, cc+dt) = 0 < 1.
      await expect(
        contract.connect(signers.charlie).buyListing(0n, 1n, { value: costWei }),
      ).to.be.revertedWithCustomError(contract, "CoverageBelowFloor");

      // (b) Proxy-buy buyer (escrow.buyer == proxy) demanding coverage reverts
      //     identically — the guard is keyed on listingIdx, not the buyer wallet.
      const ethSigners = await ethers.getSigners();
      const { proxy: daveProxy } = await setupBurnerProxy(
        registry,
        factory,
        ethSigners[4],
        ethSigners[19],
      );
      const buyData = contract.interface.encodeFunctionData("buyListing", [0n, full]);
      await expect(
        daveProxy
          .connect(ethSigners[19])
          .executeBatch([{ to: contractAddress, value: costWei, data: buyData }], {
            value: costWei,
          }),
      ).to.be.revertedWithCustomError(contract, "CoverageBelowFloor");

      // Sanity: a floor-0 buy on the same fully-booked listing still succeeds
      // (opts into shared coverage; reserves nothing).
      await contract.connect(signers.charlie).buyListing(0n, 0n, { value: costWei });
      expect((await contract.getEscrow(1n)).reservedCoverageWei).to.eq(0n);
      expect(await contract.reservedStakeWei(0n)).to.eq(full); // unchanged by the floor-0 buy
    });

    it("multi-copy capacity: k slots reserve, the (k+1)-th reverts or goes floor-0, a settle refills", async () => {
      // Infinite listing staked 2·(cc+dt) → capacity = 2 fully-covered slots.
      await publish(2n * full, 0x101n);
      const ethSigners = await ethers.getSigners();
      const dave = ethSigners[4];
      const erin = ethSigners[5];

      // Slots 1 + 2 each reserve a full slash-worth → fully booked.
      await contract.connect(signers.bob).buyListing(0n, full, { value: costWei }); // escrow 0
      await contract.connect(signers.charlie).buyListing(0n, full, { value: costWei }); // escrow 1
      expect(await contract.reservedStakeWei(0n)).to.eq(2n * full);
      expect((await contract.listings(0n)).stakedWei).to.eq(2n * full); // reserved == staked

      // (k+1)-th cautious buyer demanding full coverage reverts (capacity gone).
      await expect(
        contract.connect(dave).buyListing(0n, full, { value: costWei }),
      ).to.be.revertedWithCustomError(contract, "CoverageBelowFloor");

      // …but the SAME buyer proceeds floor-0 (the prior revert set no state, so
      // SenderAlreadyBoughtIt does not trip). reservedStakeWei is unchanged.
      await contract.connect(dave).buyListing(0n, 0n, { value: costWei }); // escrow 2
      expect((await contract.getEscrow(2n)).reservedCoverageWei).to.eq(0n);
      expect(await contract.reservedStakeWei(0n)).to.eq(2n * full);

      // Settle escrow 0 honestly → `_unlockStake` releases its full reservation.
      await contract.connect(signers.bob).approveDelivery(0, 10);
      expect(await contract.reservedStakeWei(0n)).to.eq(full); // refilled by one slot

      // A fresh fully-covered buy now succeeds against the refilled capacity.
      await contract.connect(erin).buyListing(0n, full, { value: costWei }); // escrow 3
      expect((await contract.getEscrow(3n)).reservedCoverageWei).to.eq(full);
      expect(await contract.reservedStakeWei(0n)).to.eq(2n * full);
    });

    it("M6: topUpStake just before approveDelivery does NOT inflate the reputation credit", async () => {
      // Listing A: under-staked at cc (< cc+dt) → grantable cap = min(cc, cc+dt) = cc.
      await publish(cc, 0x102n);

      // Buyer reserves the grantable floor = cc, snapshotting reservedCoverageWei
      // = cc on the escrow AT BUY.
      await contract.connect(signers.bob).buyListing(0n, cc, { value: costWei });
      expect((await contract.getEscrow(0n)).reservedCoverageWei).to.eq(cc);

      // Publisher tops the stake WELL above the ceiling right before approval. A
      // live cap would now read min(stake_now, cc+dt) = cc+dt; the buy-time
      // snapshot stays cc — only at-risk-at-buy capital earns reputation.
      await contract.topUpStake(0n, { value: dt * 2n });
      await contract.connect(signers.bob).approveDelivery(0, 10);

      // Measure reputation on a fresh high-priced listing B (so honesty does not
      // saturate). rn must reflect cc, NOT the post-topUp cc+dt.
      const priceB = 1000_00n;
      const ccB = courtCostWeiFor(priceB);
      const dtB = deterrenceWeiFor(priceB);
      const stB = ccB / 2n;
      await publish(stB, 0xb00bn, priceB); // listing index 1

      const expectedRn = cc; // == buy-time reservedCoverageWei, NOT live cap (cc+dt)
      const liquidB = (stB * 10000n) / ccB;
      let honestyB = ((stB + expectedRn) * 10000n) / (ccB + dtB);
      if (honestyB > 10000n) honestyB = 10000n;
      const expectedTrust = liquidB / 2n + honestyB / 2n;
      expect(await contract.getTrustValue(1n)).to.eq(expectedTrust);

      // Sensitivity: the inflated (bug) credit cc+dt would yield a DIFFERENT trust.
      let bugHonestyB = ((stB + (cc + dt)) * 10000n) / (ccB + dtB);
      if (bugHonestyB > 10000n) bugHonestyB = 10000n;
      expect(liquidB / 2n + bugHonestyB / 2n).to.not.eq(expectedTrust);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // M23.0 — per-listing average-rating aggregate. A soft, supplementary trust
  // signal (game-theory.md §"On the workings of trust value"), accumulated ONLY
  // on the rated success path (`EscrowLib.approveDelivery`). `getListingRating`
  // returns the running `(sum, count)` keyed by listing index; the average is
  // `sum / count` off-chain. The auto-settle 255 sentinel
  // (`claimPassedDeadline`) and disputed sales contribute nothing.
  // ─────────────────────────────────────────────────────────────────────────
  describe("M23.0 — average-rating aggregate", () => {
    const priceCents = 10_00n;
    const costWei = priceCents * WEI_PER_CENT;
    const cc = courtCostWeiFor(priceCents);
    const dt = deterrenceWeiFor(priceCents);

    /// Publish an Infinite listing as alice with one slash-worth banked so the
    /// floor-0 buys below always succeed. The listing is index 0; every escrow's
    /// `itemIdx` is 0, so all ratings key into `getListingRating(0n)`.
    async function publishInfinite(clearKey: bigint) {
      const args = await makeArgs({
        title: ethers.encodeBytes32String("RT"),
        priceCentsUSD: priceCents,
        copies: NumCopiesCategory.Infinite,
        numCopies: 0n,
        clearKey,
      });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
    }

    it("approve accumulates: two buyers rating 8 + 10 → getListingRating == (18, 2)", async () => {
      await publishInfinite(0x2300n);

      // Both buyers floor-0 the same listing (itemIdx 0 for every escrow).
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei }); // escrow 0
      await contract.connect(signers.charlie).buyListing(0n, 0n, { value: costWei }); // escrow 1

      // Nothing rated yet.
      const pre = await contract.getListingRating(0n);
      expect(pre.sum).to.eq(0n);
      expect(pre.count).to.eq(0n);
      // M27: pre-decision escrows carry the `0` struct sentinel (not rated).
      expect((await contract.getEscrow(0n)).ratingPlusOne).to.eq(0n);

      await contract.connect(signers.bob).approveDelivery(0, 8);
      await contract.connect(signers.charlie).approveDelivery(1, 10);

      const agg = await contract.getListingRating(0n);
      expect(agg.sum).to.eq(18n); // 8 + 10
      expect(agg.count).to.eq(2n);

      // M27: each rating is also persisted per-escrow as rating + 1.
      expect((await contract.getEscrow(0n)).ratingPlusOne).to.eq(9n); // 8 + 1
      expect((await contract.getEscrow(1n)).ratingPlusOne).to.eq(11n); // 10 + 1
    });

    it("auto-settle EXCLUDED: claimPassedDeadline (255 sentinel) does not accumulate → (rating, 1)", async () => {
      await publishInfinite(0x2301n);

      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei }); // escrow 0
      await contract.connect(signers.charlie).buyListing(0n, 0n, { value: costWei }); // escrow 1

      // bob rates within the window → one genuine rating.
      await contract.connect(signers.bob).approveDelivery(0, 9);

      // charlie never rates; the dispute window closes and the seller auto-claims
      // escrow 1 → EscrowCompleted(255), which MUST NOT touch listingRatings.
      await time.increase(TEST_WINDOWS.disputeWindow + 10);
      await contract.connect(signers.alice).claimPassedDeadline(1);

      const agg = await contract.getListingRating(0n);
      expect(agg.sum).to.eq(9n);
      expect(agg.count).to.eq(1n); // the auto-settled escrow added nothing — NOT 2

      // M27: the rated escrow stores 9 + 1; the auto-settled one keeps the `0`
      // struct sentinel (event sentinel 255 ↔ struct sentinel 0).
      expect((await contract.getEscrow(0n)).ratingPlusOne).to.eq(10n);
      expect((await contract.getEscrow(1n)).ratingPlusOne).to.eq(0n);
    });

    it("a 0 rating still counts: getListingRating == (0, 1) — distinct from the 255 sentinel", async () => {
      await publishInfinite(0x2302n);

      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei }); // escrow 0
      await contract.connect(signers.bob).approveDelivery(0, 0);

      const agg = await contract.getListingRating(0n);
      expect(agg.sum).to.eq(0n);
      expect(agg.count).to.eq(1n); // a genuine 0 increments count (≠ the 255 no-rating sentinel)

      // M27: a genuine 0 rating stores 0 + 1 = 1 — distinct from unrated `0`.
      expect((await contract.getEscrow(0n)).ratingPlusOne).to.eq(1n);
    });
  });

  describe("M23.1 — publisher profile pointer", () => {
    const priceCents = 10_00n;
    const cc = courtCostWeiFor(priceCents);
    const dt = deterrenceWeiFor(priceCents);
    const MANIFEST = ethers.encodeBytes32String("profile-v1");

    /// Publish one listing as alice via her proxy. `createListing` lazy-registers
    /// the resolved wallet (alice, NOT the proxy) as a publisher and pushes the
    /// listing index into her gallery → a length-1 `listingsIdxs`.
    async function publishOne() {
      const args = await makeArgs({ priceCentsUSD: priceCents });
      await createListingViaProxy(contract, aliceProxy, signers.aliceBurner, args, {
        value: cc + dt,
      });
    }

    it("setProfileManifest stores + emits; getPublisherProfile returns the pointer + length-1 gallery", async () => {
      await publishOne();

      // Keyed by msg.sender = alice (the resolved publisher wallet) — the public
      // profile path is deliberately NOT burner-proxy-routed.
      await expect(contract.connect(signers.alice).setProfileManifest(MANIFEST))
        .to.emit(contract, "PublisherProfileUpdated")
        .withArgs(signers.alice.address, MANIFEST);

      const [selfAddress, profileManifestId, listingsIdxs] = await contract.getPublisherProfile(
        signers.alice.address,
      );
      expect(selfAddress).to.eq(signers.alice.address);
      expect(profileManifestId).to.eq(MANIFEST);
      expect(listingsIdxs.length).to.eq(1); // one publish → length-1 gallery
      expect(listingsIdxs[0]).to.eq(0n); // the first listing index
    });

    it("a non-publisher reverts NotAPublisher on both setProfileManifest and getPublisherProfile", async () => {
      // charlie never published / registered as a publisher.
      await expect(
        contract.connect(signers.charlie).setProfileManifest(MANIFEST),
      ).to.be.revertedWithCustomError(contract, "NotAPublisher");
      await expect(
        contract.getPublisherProfile(signers.charlie.address),
      ).to.be.revertedWithCustomError(contract, "NotAPublisher");
    });

    it("an unset profile reads bytes32(0) (ethers.ZeroHash)", async () => {
      // alice is registered by the publish (lazy-register initializer) but never
      // calls setProfileManifest → the pointer is its bytes32(0) default.
      await publishOne();

      const [, profileManifestId] = await contract.getPublisherProfile(signers.alice.address);
      expect(profileManifestId).to.eq(ethers.ZeroHash);
    });
  });
});
