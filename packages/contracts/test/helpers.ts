import * as courtLib from "../tasks/lib/court";
import {
  BurnerProxy,
  BurnerProxyFactory,
  BurnerProxyFactory__factory,
  BurnerRegistry,
  BurnerRegistry__factory,
  FHEListingsGate,
  FHEListingsGate__factory,
  JurorCourt,
  MockV3Aggregator,
  MockV3Aggregator__factory,
} from "../types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ContractTransactionResponse, Signer } from "ethers";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

/// Test helpers shared across `FHEListingsGate.ts` and
/// `JurorCourtEscrowIntegration.ts` for the M4 burner-routed call shape, and
/// for the Phase 1 (security remediation) sig-gated registry path.
///
/// After M4, `FHEListingsGate.createListing` and `JurorCourt.castVote` reject
/// direct EOA calls — they require `msg.sender` to be a `BurnerProxy` whose
/// `burner()` is registered in `BurnerRegistry`. After Phase 1, the burner
/// must additionally sign an EIP-712 `RegisterBurner({wallet})` payload that
/// the wallet forwards to `fundAndRegister`. These helpers stand up the
/// burner stack and provide a `createListingViaProxy` convenience to keep the
/// existing test bodies focused on listing/escrow logic rather than burner
/// plumbing.
///
/// JuryWiring: the burner-stack and court-automation bodies live in
/// `tasks/lib/court.ts` (hre-injected, raw-`Wallet`-friendly, no
/// `time.increase`) so Hardhat tasks can reuse them on a real network. This
/// module keeps its exact pre-JuryWiring API as thin wrappers binding the
/// Hardhat singletons (`ethers`, `fhevm`, `time`).

/// The `{ ethers, fhevm }` context the lifted helpers run against — in tests,
/// always the Hardhat singletons.
const ctx: courtLib.CourtCtx = { ethers, fhevm };

/// Deploy a fresh `BurnerRegistry` + `BurnerProxyFactory` pair. Both are
/// stateless across publishers, so a single pair is reused inside a single
/// test (allocated in `beforeEach`).
export async function deployBurnerStack(
  deployer: HardhatEthersSigner,
): Promise<{ registry: BurnerRegistry; factory: BurnerProxyFactory }> {
  const registryFactory = (await ethers.getContractFactory(
    "BurnerRegistry",
    deployer,
  )) as BurnerRegistry__factory;
  const registry = (await registryFactory.deploy()) as BurnerRegistry;

  const proxyFactoryFactory = (await ethers.getContractFactory(
    "BurnerProxyFactory",
    deployer,
  )) as BurnerProxyFactory__factory;
  const factory = (await proxyFactoryFactory.deploy()) as BurnerProxyFactory;

  return { registry, factory };
}

/// M22.2c: `EscrowLib` and `DoublyLinkedListingsLib` are now external
/// (delegatecall-linked) libraries rather than inlined `internal` code, so
/// `getContractFactory("FHEListingsGate", deployer)` alone throws on the
/// unresolved link references. This helper deploys both libraries (they are
/// stateless — they act on the gate's storage via delegatecall, so a fresh pair
/// per gate is fine) and returns a `FHEListingsGate__factory` with their
/// addresses linked in. Every suite that deploys the gate routes through here.
///
/// Note the libraries' events/errors are still emitted from the gate's address
/// at runtime, but they live in the libraries' ABIs now — decode/assert them via
/// `EscrowLib__factory.connect(gateAddr, …)` /
/// `DoublyLinkedListingsLib__factory.connect(gateAddr, …)`, not the gate handle.
export async function deployGateFactory(
  deployer: HardhatEthersSigner,
): Promise<FHEListingsGate__factory> {
  const escrowLib = await (await ethers.getContractFactory("EscrowLib", deployer)).deploy();
  const listingsLib = await (
    await ethers.getContractFactory("DoublyLinkedListingsLib", deployer)
  ).deploy();
  // M26.0b: SettlementLib — the third delegatecall-linked library (dispute-
  // settlement math extracted from the gate for EIP-170 headroom). Like the
  // other two it errors/settles from the gate's address but lives in its own
  // ABI; decode any settlement error/event moved here via
  // `SettlementLib__factory.connect(gateAddr, …)` (none moved in M26.0b — the
  // StakeSlashed/BuyerFeeSlashed events stay gate-side).
  const settlementLib = await (
    await ethers.getContractFactory("SettlementLib", deployer)
  ).deploy();
  return (await ethers.getContractFactory("FHEListingsGate", {
    signer: deployer,
    libraries: {
      EscrowLib: await escrowLib.getAddress(),
      DoublyLinkedListingsLib: await listingsLib.getAddress(),
      SettlementLib: await settlementLib.getAddress(),
    },
  })) as FHEListingsGate__factory;
}

/// Burner-style signer for tests. Either a Hardhat-managed signer or an
/// ephemeral `ethers.Wallet` derived from a private key — both implement the
/// `signTypedData` method that EIP-712 sigs require.
export type BurnerSigner = courtLib.BurnerSigner;

/// Build a `RegisterBurner({wallet})` EIP-712 signature with `burner` as the
/// signer. The domain mirrors the on-chain `EIP712("InfoDEX-BurnerRegistry",
/// "1")` constructor, with `verifyingContract = registry`. Both Hardhat
/// signers and ephemeral `ethers.Wallet`s expose `signTypedData` with the
/// same shape, so this works for either.
export async function signRegisterBurner(
  burner: BurnerSigner,
  registry: BurnerRegistry,
  wallet: string,
): Promise<string> {
  return courtLib.signRegisterBurner(ctx, burner, registry, wallet);
}

/// Register `burner` under `wallet` in the registry (using the burner's
/// EIP-712 sig over the wallet) and CREATE2-deploy `wallet`'s `BurnerProxy`
/// through the factory. Returns the proxy bound to the burner signer so the
/// caller can `executeBatch` straight away. The proxy is funded with whatever
/// `value` is passed (0 by default).
export async function setupBurnerProxy(
  registry: BurnerRegistry,
  factory: BurnerProxyFactory,
  wallet: HardhatEthersSigner,
  burner: HardhatEthersSigner,
  opts?: { fundWei?: bigint },
): Promise<{ proxy: BurnerProxy; proxyAddr: string }> {
  return courtLib.setupBurnerProxy(ctx, registry, factory, wallet, burner, opts);
}

/// Tuple matching the Phase 1 `createListing` ABI ordering (manifestId
/// between iv and metaEvidenceURI). Kept explicit so test call sites read in
/// the same order as the Solidity function signature.
export type CreateListingArgs = [
  title: string,
  priceCentsUSD: bigint,
  copies: number,
  releaseStrategy: number,
  numCopies: bigint,
  inputKeyCt: string,
  inputProof: string,
  iv: string,
  manifestId: string,
  metaEvidenceURI: string,
];

/// A deterministic non-zero `bytes12` IV for tests that don't care about the
/// IV's value but want a non-trivial witness in storage. Matches the
/// roadmap's suggested example (`0x000000000000000000000001`).
export const TEST_IV: string = "0x000000000000000000000001";

/// All-zero `bytes12` IV. Useful for tests that want to verify the field is
/// stored exactly as passed.
export const ZERO_IV: string = "0x000000000000000000000000";

/// A deterministic non-zero `bytes32` manifestId for tests that don't care
/// about the value. `createListing` rejects `bytes32(0)`, so test bodies need
/// a sentinel handy.
export const TEST_MANIFEST_ID: string =
  "0x0000000000000000000000000000000000000000000000000000000000000001";

/// All-zero `bytes32` manifestId — should always cause `createListing` to
/// revert with `InvalidManifestId`.
export const ZERO_MANIFEST_ID: string =
  "0x0000000000000000000000000000000000000000000000000000000000000000";

/// M16.1: the court-window / finality / ETH-price constructor args, threaded
/// into every `JurorCourt` + `FHEListingsGate` deploy across the suites. Held
/// at the PRODUCTION defaults (24h windows, +4/+64 finality, 2000 USD/ETH) so
/// the time-travelling tests stay behaviourally identical — the existing
/// `time.increase(24h)` calls still land past these deadlines. The
/// short-window stack used for live e2e on Sepolia is a deploy-time override
/// only; unit tests never need it.
export const TEST_WINDOWS = {
  /// JurorCourt `voteWindow` (per-round, seconds).
  voteWindow: 24 * 60 * 60,
  /// Gate `disputeWindow` → `EscrowLib.createEscrow` disputeDeadline.
  disputeWindow: 24 * 60 * 60,
  /// Gate `appealWindow` → `EscrowLib.resolveDispute` retrialDeadline.
  appealWindow: 24 * 60 * 60,
  /// Gate SafeFinality block-delta (`allowBuyerToAccess`).
  safeFinalityBlocks: 4,
  /// Gate HardFinality block-delta (`allowBuyerToAccess`).
  hardFinalityBlocks: 64,
  /// M25.0: the seed answer for the test `MockV3Aggregator` ETH/USD feed
  /// (8-decimal USD price of 1 ETH = 2000_00000000). The gate now reads the
  /// feed instead of a stored scalar (`deployMockAggregator` / `gateCtorArgs`).
  ethPriceUsd8Dec: 2000_00000000n,
} as const;

/// M25.0: deploy a Chainlink-shaped `MockV3Aggregator` ETH/USD feed for tests
/// (8 decimals, seeded at $2000 by default — matching the production feed
/// units). `updateAnswer(price)` re-seeds it fresh (`updatedAt = now`);
/// `updateRoundData(round, price, ts, startedAt)` forces an arbitrary
/// (stale / out-of-band) round for negative tests. The live Sepolia/mainnet
/// deploy wires the real on-chain feed instead.
export async function deployMockAggregator(
  deployer: HardhatEthersSigner,
  opts?: { decimals?: number; answer?: bigint },
): Promise<MockV3Aggregator> {
  const decimals = opts?.decimals ?? 8;
  const answer = opts?.answer ?? TEST_WINDOWS.ethPriceUsd8Dec;
  const factory = (await ethers.getContractFactory(
    "MockV3Aggregator",
    deployer,
  )) as MockV3Aggregator__factory;
  return (await factory.deploy(decimals, answer)) as MockV3Aggregator;
}

/// M25.0: build the 5 `FHEListingsGate` constructor args in order. The final
/// arg is now the ETH/USD price-feed ADDRESS (a `MockV3Aggregator` in tests),
/// replacing the old `ethPriceUsd8Dec` scalar. Deploy a feed with
/// `deployMockAggregator` first, then spread `gateCtorArgs(await feed.getAddress())`.
export function gateCtorArgs(priceFeed: string) {
  return [
    TEST_WINDOWS.disputeWindow,
    TEST_WINDOWS.appealWindow,
    TEST_WINDOWS.safeFinalityBlocks,
    TEST_WINDOWS.hardFinalityBlocks,
    priceFeed,
  ] as const;
}

/// Route a `createListing` call through `proxy.executeBatch` — the only
/// shape `FHEListingsGate` accepts after M4. Any ETH supplied through
/// `opts.value` is forwarded as `msg.value` to `createListing` (and the
/// outer batch is paid the same amount so it has the funds to forward).
export async function createListingViaProxy(
  listingsGate: FHEListingsGate,
  proxy: BurnerProxy,
  burner: Signer,
  args: CreateListingArgs,
  opts?: { value?: bigint },
): Promise<ContractTransactionResponse> {
  const value = opts?.value ?? 0n;
  const data = listingsGate.interface.encodeFunctionData("createListing", args);
  return proxy
    .connect(burner)
    .executeBatch([{ to: await listingsGate.getAddress(), value, data }], { value });
}

/// Wire the same `BurnerRegistry` into both gate contracts (mirrors the
/// `deploy.ts` linkage). The deployer signer must be the OG / admin of the
/// respective contract. `setBurnerRegistry` is one-shot per Phase 1, so this
/// helper is only safe on freshly deployed gate contracts.
export async function wireBurnerRegistry(
  deployer: HardhatEthersSigner,
  registry: BurnerRegistry,
  listingsGate: FHEListingsGate,
  jurorCourt: JurorCourt,
): Promise<void> {
  const registryAddr = await registry.getAddress();
  await listingsGate.connect(deployer).setBurnerRegistry(registryAddr);
  await jurorCourt.connect(deployer).setBurnerRegistry(registryAddr);
}

/// M26.0 (C1): wire the same `BurnerProxyFactory` into both gate contracts
/// (mirrors `wireBurnerRegistry` and the `deploy.ts` linkage). `_resolveWallet`
/// reverts `NotCanonicalProxy` unless the factory is wired, so suites that route
/// `createListing` / `castVote` / `delistListing` through a proxy must call this
/// alongside `wireBurnerRegistry`. The deployer must be the OG (gate) / admin
/// (court); `setBurnerProxyFactory` is one-shot, so this is only safe on freshly
/// deployed gate contracts.
export async function wireBurnerProxyFactory(
  deployer: HardhatEthersSigner,
  factory: BurnerProxyFactory,
  listingsGate: FHEListingsGate,
  jurorCourt: JurorCourt,
): Promise<void> {
  const factoryAddr = await factory.getAddress();
  await listingsGate.connect(deployer).setBurnerProxyFactory(factoryAddr);
  await jurorCourt.connect(deployer).setBurnerProxyFactory(factoryAddr);
}

/// M26.1 (Finding 2): wire the gate as the court's sole authorised arbitrable —
/// the reverse of the gate's `setArbitrator(court)`. `createDispute` now reverts
/// `OnlyArbitrable` unless this is set, so every suite whose gate raises disputes
/// must call this. `setArbitrable` is admin-gated + one-shot (the court admin is
/// `deployer`), so this is only safe on a freshly deployed court.
export async function wireArbitrable(
  deployer: HardhatEthersSigner,
  listingsGate: FHEListingsGate,
  jurorCourt: JurorCourt,
): Promise<void> {
  const gateAddr = await listingsGate.getAddress();
  await jurorCourt.connect(deployer).setArbitrable(gateAddr);
}

// ─────────────────────────────────────────────────────────────────────────
// M16.0 — trustless court finalization helpers.
//
// The pre-M16.0 admin shortcut `executeRuling(id, sellerCount, buyerCount,
// votedSeller[], votedBuyer[])` is gone. Finalization now exercises the real
// FHE path: jurors cast encrypted ballots → the round's ballots are marked
// publicly decryptable (all-voted trigger in `castVote`, or the window-close
// `requestFinalize`) → an off-chain `hre.fhevm.publicDecrypt` yields the
// KMS-signed cleartexts + proof → anyone calls `finalize`, where
// `FHE.checkSignatures` is the trust anchor.
//
// JuryWiring: the bodies moved to `tasks/lib/court.ts` so `task:arbitrate`
// can drive the same flow on live Sepolia. These wrappers bind the Hardhat
// singletons and the `time.increase` window-close shortcut, keeping the
// (large) number of ported call sites unchanged.
// ─────────────────────────────────────────────────────────────────────────

/// A single v1 juror wired to a burner proxy, so encrypted `castVote` calls
/// route through `JurorCourt._resolveWallet()` to the juror wallet.
export type JurorProxy = courtLib.JurorProxy;

/// The fixed v1 fast-lane voter set `{admin, ai1, ai2}`, each behind a proxy.
export type CourtVoters = courtLib.CourtVoters;

/// Wire the AI voter slots on the court and stand up burner proxies for all
/// three v1 jurors. `admin` must be the court's deployer/admin (its resolved
/// wallet is `admin.address`). Returns the bundle consumed by `ruleViaCourt`.
export async function setupCourtVoters(
  registry: BurnerRegistry,
  factory: BurnerProxyFactory,
  court: JurorCourt,
  admin: HardhatEthersSigner,
  adminBurner: HardhatEthersSigner,
  ai1: HardhatEthersSigner,
  ai1Burner: HardhatEthersSigner,
  ai2: HardhatEthersSigner,
  ai2Burner: HardhatEthersSigner,
): Promise<CourtVoters> {
  return courtLib.setupCourtVoters(
    ctx,
    registry,
    factory,
    court,
    admin,
    adminBurner,
    ai1,
    ai1Burner,
    ai2,
    ai2Burner,
  );
}

/// Cast one encrypted ballot (1 = seller wins, 2 = buyer wins) through a
/// juror's proxy. The FHE input is encrypted relative to
/// `(courtAddress, proxyAddr)` because the proxy is the on-chain `msg.sender`
/// of `castVote`.
export async function castVoteViaProxy(
  court: JurorCourt,
  courtAddress: string,
  juror: JurorProxy,
  disputeId: bigint | number,
  vote: bigint,
): Promise<ContractTransactionResponse> {
  return courtLib.castVoteViaProxy(ctx, court, courtAddress, juror, disputeId, vote);
}

/// Read the round's three ballot handles in the canonical `{admin, ai1, ai2}`
/// order, fetch their KMS-signed public decryption, and submit `finalize`
/// from `from` (any signer — finalization is permissionless). Assumes the
/// round was already marked decryptable (all-voted trigger or
/// `requestFinalize`). Returns the (un-awaited) finalize tx so callers can
/// assert on its events.
export async function finalizeDispute(
  court: JurorCourt,
  voters: CourtVoters,
  disputeId: bigint | number,
  from: Signer,
): Promise<ContractTransactionResponse> {
  return courtLib.finalizeDispute(ctx, court, voters, disputeId, from);
}

/// End-to-end replacement for the old `executeRuling(id, s, b, …)` shortcut.
/// Casts the given per-juror ballots inside the vote window, then drives the
/// permissionless finalize path. `votes` maps jurors to 1 (seller) / 2
/// (buyer); omit a juror to abstain. With fewer than three voters the window
/// must close first, so the wrapper binds a `waitPastVoteDeadline` that
/// time-travels past the 24h deadline before `requestFinalize`; pass
/// `opts.allVoted` when all three vote (the in-`castVote` trigger already
/// marked the round, so no time-travel). `from` drives `requestFinalize` +
/// `finalize` — any signer, to exercise permissionlessness.
export async function ruleViaCourt(
  court: JurorCourt,
  courtAddress: string,
  voters: CourtVoters,
  disputeId: bigint | number,
  votes: { admin?: bigint; ai1?: bigint; ai2?: bigint },
  from: Signer,
  opts?: { allVoted?: boolean },
): Promise<ContractTransactionResponse> {
  return courtLib.ruleViaCourt(ctx, court, courtAddress, voters, disputeId, votes, from, {
    allVoted: opts?.allVoted,
    waitPastVoteDeadline: async () => {
      await time.increase(TEST_WINDOWS.voteWindow + 10);
    },
  });
}
