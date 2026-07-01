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
  wireBurnerProxyFactory,
  wireArbitrable,
  wireBurnerRegistry,
} from "./helpers";

// Mirror the on-chain enums for readability.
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
  aliceBurner: HardhatEthersSigner;
  adminBurner: HardhatEthersSigner; // burner EOA for the admin (used to route castVote)
  ai1: HardhatEthersSigner;
  ai1Burner: HardhatEthersSigner;
  ai2: HardhatEthersSigner;
  ai2Burner: HardhatEthersSigner;
  eve: HardhatEthersSigner; // unauthorised wallet
  eveBurner: HardhatEthersSigner;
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
  };
}

async function encryptKey(contractAddress: string, signerAddress: string, clearKey: bigint) {
  return fhevm.createEncryptedInput(contractAddress, signerAddress).add128(clearKey).encrypt();
}

/// Encode a `castVote(disputeID, vote)` call through `proxy.executeBatch` so
/// `JurorCourt._resolveWallet()` sees the proxy as `msg.sender`. The FHE
/// input is encrypted relative to `(courtAddress, proxyAddr)` because the
/// proxy is the actual on-chain caller.
async function castVoteViaProxy(
  court: JurorCourt,
  courtAddress: string,
  proxy: BurnerProxy,
  proxyAddr: string,
  burner: HardhatEthersSigner,
  disputeId: bigint | number,
  vote: bigint,
) {
  const enc = await fhevm.createEncryptedInput(courtAddress, proxyAddr).add128(vote).encrypt();
  const data = court.interface.encodeFunctionData("castVote", [
    disputeId,
    enc.handles[0] as unknown as string,
    enc.inputProof as unknown as string,
  ]);
  return proxy.connect(burner).executeBatch([{ to: courtAddress, value: 0n, data }]);
}

describe("JurorCourt — SR4 fast-lane (tier ABI + voting + quorum + windows)", () => {
  let signers: Signers;
  let contract: FHEListingsGate;
  let contractAddress: string;
  let courtContract: JurorCourt;
  let courtAddress: string;

  let registry: BurnerRegistry;
  let factory: BurnerProxyFactory;

  let aliceProxy: BurnerProxy;
  let aliceProxyAddr: string;
  let adminProxy: BurnerProxy;
  let adminProxyAddr: string;
  let ai1Proxy: BurnerProxy;
  let ai1ProxyAddr: string;
  let ai2Proxy: BurnerProxy;
  let ai2ProxyAddr: string;
  let eveProxy: BurnerProxy;
  let eveProxyAddr: string;

  before(async () => {
    const ethSigners = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[1],
      bob: ethSigners[2],
      // Indices 10..14 reserved by Burner.ts; 15 = aliceBurner across the
      // other suites. SR4 uses fresh slots so all the proxy stacks coexist.
      aliceBurner: ethSigners[15],
      ai1: ethSigners[3],
      ai1Burner: ethSigners[16],
      ai2: ethSigners[4],
      ai2Burner: ethSigners[17],
      adminBurner: ethSigners[18],
      eve: ethSigners[5],
      eveBurner: ethSigners[19],
    };
  });

  /// Per-test deploy. `setAIVoters` is intentionally NOT called here so each
  /// `describe` can decide whether/when to wire the voter slots (the
  /// one-shot test wires them itself).
  async function freshDeploy() {
    ({ contract, address: contractAddress, courtContract } = await deployGate(signers.deployer));
    courtAddress = await courtContract.getAddress();
    ({ registry, factory } = await deployBurnerStack(signers.deployer));
    await wireBurnerRegistry(signers.deployer, registry, contract, courtContract);
    await wireBurnerProxyFactory(signers.deployer, factory, contract, courtContract);
    ({ proxy: aliceProxy, proxyAddr: aliceProxyAddr } = await setupBurnerProxy(
      registry,
      factory,
      signers.alice,
      signers.aliceBurner,
    ));
    ({ proxy: adminProxy, proxyAddr: adminProxyAddr } = await setupBurnerProxy(
      registry,
      factory,
      signers.deployer,
      signers.adminBurner,
    ));
    ({ proxy: ai1Proxy, proxyAddr: ai1ProxyAddr } = await setupBurnerProxy(
      registry,
      factory,
      signers.ai1,
      signers.ai1Burner,
    ));
    ({ proxy: ai2Proxy, proxyAddr: ai2ProxyAddr } = await setupBurnerProxy(
      registry,
      factory,
      signers.ai2,
      signers.ai2Burner,
    ));
    ({ proxy: eveProxy, proxyAddr: eveProxyAddr } = await setupBurnerProxy(
      registry,
      factory,
      signers.eve,
      signers.eveBurner,
    ));
  }

  async function wireVoters() {
    await courtContract
      .connect(signers.deployer)
      .setAIVoters(signers.ai1.address, signers.ai2.address);
  }

  /// Assemble the M16.0 `CourtVoters` bundle from the proxies stood up in
  /// `freshDeploy`. Call after `freshDeploy` + `wireVoters`.
  function makeVoters(): CourtVoters {
    return {
      admin: {
        proxy: adminProxy,
        proxyAddr: adminProxyAddr,
        burner: signers.adminBurner,
        wallet: signers.deployer.address,
      },
      ai1: {
        proxy: ai1Proxy,
        proxyAddr: ai1ProxyAddr,
        burner: signers.ai1Burner,
        wallet: signers.ai1.address,
      },
      ai2: {
        proxy: ai2Proxy,
        proxyAddr: ai2ProxyAddr,
        burner: signers.ai2Burner,
        wallet: signers.ai2.address,
      },
    };
  }

  /// Stand up a Small-tier dispute through the gate so SR4 tests have a
  /// concrete disputeId to operate on. Returns escrowId = disputeId = 0.
  async function openSmallDispute() {
    const priceCents = 100_00n;
    const cc = courtCostWeiFor(priceCents);
    const dt = deterrenceWeiFor(priceCents);
    const stake = cc + dt;

    const enc = await encryptKey(contractAddress, aliceProxyAddr, 0xdeadn);
    const args: CreateListingArgs = [
      ethers.encodeBytes32String("SR4"),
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

    const costWei = priceCents * WEI_PER_CENT;
    await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
    await contract
      .connect(signers.bob)
      .raiseDispute(0, CourtTier.Small, "ar://evidence", { value: stake });
    return { priceCents, cc, dt, stake, costWei };
  }

  describe("M26.1 — createDispute auth (Finding 2) + stray ETH (L1)", () => {
    beforeEach(async () => {
      await freshDeploy();
      await wireVoters();
    });

    // The (courtCostWei, tier) / (tier) shapes the court's decoders expect.
    const createExtra = () =>
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint256", "uint8"],
        [courtCostWeiFor(100_00n), CourtTier.Small],
      );
    const appealExtra = () =>
      ethers.AbiCoder.defaultAbiCoder().encode(["uint8"], [CourtTier.Small]);

    // Wire a throwaway court to an EOA arbitrable so the guards behind the
    // OnlyArbitrable gate (the L1 msg.value check) are reachable directly — the
    // real arbitrable (the gate) never attaches ETH. Uses `.staticCall` for the
    // revert assertions (the FHEVM plugin chokes on tx-path custom-error reverts).
    async function courtWithEoaArbitrable() {
      const courtFactory = await ethers.getContractFactory("JurorCourt", signers.deployer);
      const c = await courtFactory.deploy(TEST_WINDOWS.voteWindow);
      await c.connect(signers.deployer).setAIVoters(signers.ai1.address, signers.ai2.address);
      await c.connect(signers.deployer).setArbitrable(signers.eve.address);
      return c;
    }

    it("Finding 2: a non-arbitrable createDispute caller reverts OnlyArbitrable", async () => {
      // arbitrable is wired to the gate (freshDeploy → deployGate → wireArbitrable);
      // eve is not the gate, so her direct call is rejected.
      await expect(
        courtContract.connect(signers.eve).createDispute.staticCall(2n, createExtra()),
      ).to.be.revertedWithCustomError(courtContract, "OnlyArbitrable");
    });

    it("Finding 2: the wired gate still raises a dispute end-to-end", async () => {
      await openSmallDispute();
      const d = await courtContract.disputes(0);
      expect(d.tier).to.eq(CourtTier.Small);
      // `d.arbitrable` (the per-dispute field) is now provably the wired gate.
      expect(d.arbitrable).to.eq(contractAddress);
    });

    it("L1: createDispute reverts UnexpectedETH on stray msg.value", async () => {
      const c = await courtWithEoaArbitrable();
      await expect(
        c.connect(signers.eve).createDispute.staticCall(2n, createExtra(), { value: 1n }),
      ).to.be.revertedWithCustomError(c, "UnexpectedETH");
    });

    it("L1: appeal reverts UnexpectedETH on stray msg.value", async () => {
      const c = await courtWithEoaArbitrable();
      // eve (the arbitrable) mints dispute 0 with no value (succeeds), then
      // attaching ETH on the appeal is rejected before the round/tier decode.
      await c.connect(signers.eve).createDispute(2n, createExtra());
      await expect(
        c.connect(signers.eve).appeal.staticCall(0, appealExtra(), { value: 1n }),
      ).to.be.revertedWithCustomError(c, "UnexpectedETH");
    });
  });

  describe("Tier dispatch (game-theory.md §Court tiers)", () => {
    beforeEach(async () => {
      await freshDeploy();
      await wireVoters();
    });

    it("raiseDispute(_, Small) creates a Small-tier dispute and seals tier on Dispute", async () => {
      await openSmallDispute();
      const d = await courtContract.disputes(0);
      expect(d.tier).to.eq(CourtTier.Small);
    });

    it("raiseDispute(_, Medium) reverts UnsupportedTierInV1", async () => {
      const priceCents = 100_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const stake = cc + dt;
      const enc = await encryptKey(contractAddress, aliceProxyAddr, 0x1n);
      const args: CreateListingArgs = [
        ethers.encodeBytes32String("Tier"),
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
      const costWei = priceCents * WEI_PER_CENT;
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await expect(
        contract
          .connect(signers.bob)
          .raiseDispute(0, CourtTier.Medium, "ar://evidence", { value: stake }),
      ).to.be.revertedWithCustomError(courtContract, "UnsupportedTierInV1");
    });

    it("raiseDispute(_, Large) reverts UnsupportedTierInV1", async () => {
      const priceCents = 100_00n;
      const cc = courtCostWeiFor(priceCents);
      const dt = deterrenceWeiFor(priceCents);
      const stake = cc + dt;
      const enc = await encryptKey(contractAddress, aliceProxyAddr, 0x2n);
      const args: CreateListingArgs = [
        ethers.encodeBytes32String("Tier"),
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
      const costWei = priceCents * WEI_PER_CENT;
      await contract.connect(signers.bob).buyListing(0n, 0n, { value: costWei });
      await expect(
        contract
          .connect(signers.bob)
          .raiseDispute(0, CourtTier.Large, "ar://evidence", { value: stake }),
      ).to.be.revertedWithCustomError(courtContract, "UnsupportedTierInV1");
    });
  });

  describe("arbitrationCost (SR4 extraData layout)", () => {
    beforeEach(async () => {
      await freshDeploy();
    });

    it("decodes (courtCostWei, Small) and returns the cost", async () => {
      const expected = courtCostWeiFor(100_00n);
      const extraData = ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint256", "uint8"],
        [expected, CourtTier.Small],
      );
      const cost = await courtContract.arbitrationCost(extraData);
      expect(cost).to.eq(expected);
    });

    it("(courtCostWei, Medium) reverts UnsupportedTierInV1", async () => {
      const extraData = ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint256", "uint8"],
        [courtCostWeiFor(100_00n), CourtTier.Medium],
      );
      await expect(courtContract.arbitrationCost(extraData)).to.be.revertedWithCustomError(
        courtContract,
        "UnsupportedTierInV1",
      );
    });

    it("(courtCostWei, Large) reverts UnsupportedTierInV1", async () => {
      const extraData = ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint256", "uint8"],
        [courtCostWeiFor(100_00n), CourtTier.Large],
      );
      await expect(courtContract.arbitrationCost(extraData)).to.be.revertedWithCustomError(
        courtContract,
        "UnsupportedTierInV1",
      );
    });

    it("empty extraData returns 0 (legacy ERC-792 zero-fee path)", async () => {
      expect(await courtContract.arbitrationCost("0x")).to.eq(0);
    });
  });

  describe("setAIVoters (one-shot)", () => {
    beforeEach(async () => {
      await freshDeploy();
    });

    it("first call wires ai1 / ai2", async () => {
      await courtContract
        .connect(signers.deployer)
        .setAIVoters(signers.ai1.address, signers.ai2.address);
      expect(await courtContract.ai1()).to.eq(signers.ai1.address);
      expect(await courtContract.ai2()).to.eq(signers.ai2.address);
    });

    it("second call reverts VotersAlreadySet", async () => {
      await courtContract
        .connect(signers.deployer)
        .setAIVoters(signers.ai1.address, signers.ai2.address);
      await expect(
        courtContract
          .connect(signers.deployer)
          .setAIVoters(signers.ai1.address, signers.ai2.address),
      ).to.be.revertedWithCustomError(courtContract, "VotersAlreadySet");
    });

    it("rejects zero address for either slot (InvalidAIVoters)", async () => {
      await expect(
        courtContract
          .connect(signers.deployer)
          .setAIVoters(ethers.ZeroAddress, signers.ai2.address),
      ).to.be.revertedWithCustomError(courtContract, "InvalidAIVoters");
      await expect(
        courtContract
          .connect(signers.deployer)
          .setAIVoters(signers.ai1.address, ethers.ZeroAddress),
      ).to.be.revertedWithCustomError(courtContract, "InvalidAIVoters");
    });

    it("only admin can call (OnlyAdmin)", async () => {
      await expect(
        courtContract.connect(signers.alice).setAIVoters(signers.ai1.address, signers.ai2.address),
      ).to.be.revertedWithCustomError(courtContract, "OnlyAdmin");
    });
  });

  describe("castVote authorization (v1 fast-lane voter set)", () => {
    beforeEach(async () => {
      await freshDeploy();
      await wireVoters();
      await openSmallDispute();
    });

    it("admin (via burner proxy) succeeds", async () => {
      await castVoteViaProxy(
        courtContract,
        courtAddress,
        adminProxy,
        adminProxyAddr,
        signers.adminBurner,
        0,
        2n,
      );
      expect(await courtContract.hasVoted(0, 0, signers.deployer.address)).to.eq(true);
    });

    it("ai1 succeeds (emits JurorVoted with the resolved wallet + round, no vote content)", async () => {
      await expect(
        castVoteViaProxy(
          courtContract,
          courtAddress,
          ai1Proxy,
          ai1ProxyAddr,
          signers.ai1Burner,
          0,
          2n,
        ),
      )
        .to.emit(courtContract, "JurorVoted")
        .withArgs(0n, signers.ai1.address, 0n);
      expect(await courtContract.hasVoted(0, 0, signers.ai1.address)).to.eq(true);
    });

    it("ai2 succeeds", async () => {
      await castVoteViaProxy(
        courtContract,
        courtAddress,
        ai2Proxy,
        ai2ProxyAddr,
        signers.ai2Burner,
        0,
        1n,
      );
      expect(await courtContract.hasVoted(0, 0, signers.ai2.address)).to.eq(true);
    });

    it("wallet outside {admin, ai1, ai2} reverts NotAuthorizedVoter", async () => {
      await expect(
        castVoteViaProxy(
          courtContract,
          courtAddress,
          eveProxy,
          eveProxyAddr,
          signers.eveBurner,
          0,
          2n,
        ),
      ).to.be.revertedWithCustomError(courtContract, "NotAuthorizedVoter");
    });

    it("same voter casting twice reverts AlreadyVoted", async () => {
      await castVoteViaProxy(
        courtContract,
        courtAddress,
        ai1Proxy,
        ai1ProxyAddr,
        signers.ai1Burner,
        0,
        2n,
      );
      await expect(
        castVoteViaProxy(
          courtContract,
          courtAddress,
          ai1Proxy,
          ai1ProxyAddr,
          signers.ai1Burner,
          0,
          1n,
        ),
      ).to.be.revertedWithCustomError(courtContract, "AlreadyVoted");
    });
  });

  describe("Vote window (24h)", () => {
    beforeEach(async () => {
      await freshDeploy();
      await wireVoters();
      await openSmallDispute();
    });

    it("castVote inside the 24h window succeeds", async () => {
      // Move 12h forward — still well inside the window.
      await time.increase(12 * 60 * 60);
      await castVoteViaProxy(
        courtContract,
        courtAddress,
        ai1Proxy,
        ai1ProxyAddr,
        signers.ai1Burner,
        0,
        2n,
      );
      expect(await courtContract.hasVoted(0, 0, signers.ai1.address)).to.eq(true);
    });

    it("castVote after voteDeadline reverts VotingEnded", async () => {
      await time.increase(24 * 60 * 60 + 10);
      await expect(
        castVoteViaProxy(
          courtContract,
          courtAddress,
          ai1Proxy,
          ai1ProxyAddr,
          signers.ai1Burner,
          0,
          2n,
        ),
      ).to.be.revertedWithCustomError(courtContract, "VotingEnded");
    });
  });

  // M16.0: the tally is now derived from real encrypted ballots + the
  // permissionless public-decryption `finalize` — the admin `executeRuling`
  // tally shortcut is gone. Each test casts ballots inside the window, then a
  // NON-juror (`eve`) drives `requestFinalize` → publicDecrypt → `finalize`,
  // exercising the trustless path end to end.
  describe("2-of-3 quorum (public-decryption finalize)", () => {
    let voters: CourtVoters;
    beforeEach(async () => {
      await freshDeploy();
      await wireVoters();
      voters = makeVoters();
      await openSmallDispute();
    });

    it("≥2 same-side (buyer 2, seller 0) → buyer wins (escrow → AwaitingFinalization for SR5 appeal window)", async () => {
      await expect(
        ruleViaCourt(courtContract, courtAddress, voters, 0, { admin: 2n, ai1: 2n }, signers.eve),
      )
        .to.emit(courtContract, "RulingExecuted")
        .withArgs(0n, 2n, 0n);
      // M21.1: roundRuling mirrors the event for round 0 — ruling 2 (buyer)
      // stored as the +1 sentinel (3).
      expect(await courtContract.roundRuling(0, 0)).to.eq(3n);
      const escrow = await contract.getEscrow(0);
      // SR5: majority verdicts land in AwaitingFinalization during the 24h
      // appeal window. The final escrow status (DisputeEndedBuyerWon) only
      // appears after `finalizeIfAppealWindowClosed` runs.
      expect(escrow.status).to.eq(EscrowStatus.AwaitingFinalization);
    });

    it("≥2 same-side over a single dissenter (buyer 2, seller 1) → buyer wins (AwaitingFinalization, all-voted trigger)", async () => {
      // All three vote → the in-`castVote` trigger marks the round decryptable
      // with no window wait.
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 2n, ai1: 2n, ai2: 1n },
        signers.eve,
        { allVoted: true },
      );
      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.AwaitingFinalization);
    });

    it("≥2 same-side (seller 2, buyer 0) → seller wins (AwaitingFinalization)", async () => {
      await ruleViaCourt(
        courtContract,
        courtAddress,
        voters,
        0,
        { admin: 1n, ai1: 1n },
        signers.eve,
      );
      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.AwaitingFinalization);
    });

    it("1 buyer + 1 seller + 1 abstention → no-majority (escrow → AwaitingRetrial, emits RetrialTriggered)", async () => {
      await expect(
        ruleViaCourt(courtContract, courtAddress, voters, 0, { admin: 1n, ai1: 2n }, signers.eve),
      )
        .to.emit(contract, "RetrialTriggered")
        .withArgs(0n, 0n);
      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.AwaitingRetrial);
    });

    it("0 votes → no-majority (escrow → AwaitingRetrial)", async () => {
      await ruleViaCourt(courtContract, courtAddress, voters, 0, {}, signers.eve);
      const escrow = await contract.getEscrow(0);
      expect(escrow.status).to.eq(EscrowStatus.AwaitingRetrial);
    });
  });

  // M16.0 finalize guards & negatives (internal-docs.md §3). Permissionlessness is
  // already proven by every quorum test above driving the flow from `eve`
  // (a non-juror); these cover the revert guards.
  describe("M16.0 finalize guards & negatives", () => {
    beforeEach(async () => {
      await freshDeploy();
      await wireVoters();
      await openSmallDispute();
    });

    it("requestFinalize before the window closes (and before all-voted) reverts VotingNotEnded", async () => {
      // One vote cast, window still open → not yet finalizable.
      await castVoteViaProxy(
        courtContract,
        courtAddress,
        adminProxy,
        adminProxyAddr,
        signers.adminBurner,
        0,
        2n,
      );
      await expect(
        courtContract.connect(signers.eve).requestFinalize(0),
      ).to.be.revertedWithCustomError(courtContract, "VotingNotEnded");
    });

    it("finalize before the round is marked decryptable reverts NotMarkedForDecryption", async () => {
      // Votes cast + window closed, but `requestFinalize` not called yet.
      await castVoteViaProxy(
        courtContract,
        courtAddress,
        adminProxy,
        adminProxyAddr,
        signers.adminBurner,
        0,
        2n,
      );
      await time.increase(24 * 60 * 60 + 10);
      await expect(
        courtContract.connect(signers.eve).finalize(0, "0x", "0x"),
      ).to.be.revertedWithCustomError(courtContract, "NotMarkedForDecryption");
    });

    it("finalize with forged/empty cleartexts reverts in checkSignatures", async () => {
      // 2 votes, window closes, ballots marked decryptable — then an
      // unsigned/empty payload must fail KMS signature verification.
      await castVoteViaProxy(
        courtContract,
        courtAddress,
        adminProxy,
        adminProxyAddr,
        signers.adminBurner,
        0,
        2n,
      );
      await castVoteViaProxy(
        courtContract,
        courtAddress,
        ai1Proxy,
        ai1ProxyAddr,
        signers.ai1Burner,
        0,
        2n,
      );
      await time.increase(24 * 60 * 60 + 10);
      await courtContract.connect(signers.eve).requestFinalize(0);
      await expect(courtContract.connect(signers.eve).finalize(0, "0x", "0x")).to.be.reverted;
    });
  });
});
