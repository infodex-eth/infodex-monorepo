import {
  BurnerProxy,
  BurnerProxyFactory,
  BurnerProxyFactory__factory,
  BurnerRegistry,
  BurnerRegistry__factory,
  FHEListingsGate,
  JurorCourt,
} from "../types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ContractTransactionResponse, HDNodeWallet, Wallet, Signer } from "ethers";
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

/// Burner-style signer for tests. Either a Hardhat-managed signer or an
/// ephemeral `ethers.Wallet` derived from a private key — both implement the
/// `signTypedData` method that EIP-712 sigs require.
export type BurnerSigner = HardhatEthersSigner | Wallet | HDNodeWallet;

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
  const network = await ethers.provider.getNetwork();
  const registryAddr = await registry.getAddress();
  const domain = {
    name: "InfoDEX-BurnerRegistry",
    version: "1",
    chainId: network.chainId,
    verifyingContract: registryAddr,
  };
  const types = {
    RegisterBurner: [{ name: "wallet", type: "address" }],
  };
  const value = { wallet };
  return burner.signTypedData(domain, types, value);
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
  const sig = await signRegisterBurner(burner, registry, wallet.address);
  await registry
    .connect(wallet)
    .fundAndRegister(burner.address, sig, { value: opts?.fundWei ?? 0n });
  await factory.connect(burner).deployProxy(burner.address);
  const proxyAddr = await factory.predictProxyAddress(burner.address);
  const proxy = (await ethers.getContractAt("BurnerProxy", proxyAddr, burner)) as BurnerProxy;
  return { proxy, proxyAddr };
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
  /// Gate `ethPriceUsd8Dec` (8-decimal USD price of 1 ETH = 2000_00000000).
  ethPriceUsd8Dec: 2000_00000000n,
} as const;

/// Spread into a `FHEListingsGate` deploy: the 5 constructor args in order.
export const GATE_CTOR_ARGS = [
  TEST_WINDOWS.disputeWindow,
  TEST_WINDOWS.appealWindow,
  TEST_WINDOWS.safeFinalityBlocks,
  TEST_WINDOWS.hardFinalityBlocks,
  TEST_WINDOWS.ethPriceUsd8Dec,
] as const;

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

// ─────────────────────────────────────────────────────────────────────────
// M16.0 — trustless court finalization helpers.
//
// The pre-M16.0 admin shortcut `executeRuling(id, sellerCount, buyerCount,
// votedSeller[], votedBuyer[])` is gone. Finalization now exercises the real
// FHE path: jurors cast encrypted ballots → the round's ballots are marked
// publicly decryptable (all-voted trigger in `castVote`, or the window-close
// `requestFinalize`) → an off-chain `hre.fhevm.publicDecrypt` yields the
// KMS-signed cleartexts + proof → anyone calls `finalize`, where
// `FHE.checkSignatures` is the trust anchor. These helpers keep the (large)
// number of ported call sites DRY.
// ─────────────────────────────────────────────────────────────────────────

/// A single v1 juror wired to a burner proxy, so encrypted `castVote` calls
/// route through `JurorCourt._resolveWallet()` to the juror wallet.
export type JurorProxy = {
  proxy: BurnerProxy;
  proxyAddr: string;
  burner: HardhatEthersSigner;
  /// The resolved juror wallet (admin / ai1 / ai2 address) — the canonical
  /// key into `ballotOf` and the order `finalize` rebuilds handles in.
  wallet: string;
};

/// The fixed v1 fast-lane voter set `{admin, ai1, ai2}`, each behind a proxy.
export type CourtVoters = {
  admin: JurorProxy;
  ai1: JurorProxy;
  ai2: JurorProxy;
};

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
  await court.connect(admin).setAIVoters(ai1.address, ai2.address);
  const a = await setupBurnerProxy(registry, factory, admin, adminBurner);
  const b = await setupBurnerProxy(registry, factory, ai1, ai1Burner);
  const c = await setupBurnerProxy(registry, factory, ai2, ai2Burner);
  return {
    admin: { ...a, burner: adminBurner, wallet: admin.address },
    ai1: { ...b, burner: ai1Burner, wallet: ai1.address },
    ai2: { ...c, burner: ai2Burner, wallet: ai2.address },
  };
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
  const enc = await fhevm
    .createEncryptedInput(courtAddress, juror.proxyAddr)
    .add128(vote)
    .encrypt();
  const data = court.interface.encodeFunctionData("castVote", [
    disputeId,
    enc.handles[0] as unknown as string,
    enc.inputProof as unknown as string,
  ]);
  return juror.proxy.connect(juror.burner).executeBatch([{ to: courtAddress, value: 0n, data }]);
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
  const round = await court.getAppealRound(disputeId);
  const handles = [
    await court.ballotOf(disputeId, round, voters.admin.wallet),
    await court.ballotOf(disputeId, round, voters.ai1.wallet),
    await court.ballotOf(disputeId, round, voters.ai2.wallet),
  ];
  const { abiEncodedClearValues, decryptionProof } = await fhevm.publicDecrypt(handles);
  return court.connect(from).finalize(disputeId, abiEncodedClearValues, decryptionProof);
}

/// End-to-end replacement for the old `executeRuling(id, s, b, …)` shortcut.
/// Casts the given per-juror ballots inside the vote window, then drives the
/// permissionless finalize path. `votes` maps jurors to 1 (seller) / 2
/// (buyer); omit a juror to abstain. With fewer than three voters the window
/// must close first, so the helper time-travels past the 24h deadline and
/// calls `requestFinalize`; pass `opts.allVoted` when all three vote (the
/// in-`castVote` trigger already marked the round, so no time-travel). `from`
/// drives `requestFinalize` + `finalize` — any signer, to exercise
/// permissionlessness.
export async function ruleViaCourt(
  court: JurorCourt,
  courtAddress: string,
  voters: CourtVoters,
  disputeId: bigint | number,
  votes: { admin?: bigint; ai1?: bigint; ai2?: bigint },
  from: Signer,
  opts?: { allVoted?: boolean },
): Promise<ContractTransactionResponse> {
  if (votes.admin !== undefined)
    await castVoteViaProxy(court, courtAddress, voters.admin, disputeId, votes.admin);
  if (votes.ai1 !== undefined)
    await castVoteViaProxy(court, courtAddress, voters.ai1, disputeId, votes.ai1);
  if (votes.ai2 !== undefined)
    await castVoteViaProxy(court, courtAddress, voters.ai2, disputeId, votes.ai2);

  if (!opts?.allVoted) {
    await time.increase(TEST_WINDOWS.voteWindow + 10);
    await court.connect(from).requestFinalize(disputeId);
  }
  return finalizeDispute(court, voters, disputeId, from);
}
