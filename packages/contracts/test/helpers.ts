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
import { ContractTransactionResponse } from "ethers";
import { ethers } from "hardhat";

/// Test helpers shared across `FHEListingsGate.ts` and
/// `JurorCourtEscrowIntegration.ts` for the M4 burner-routed call shape.
///
/// After M4, `FHEListingsGate.createListing` and `JurorCourt.castVote` reject
/// direct EOA calls — they require `msg.sender` to be a `BurnerProxy` whose
/// `burner()` is registered in `BurnerRegistry`. These helpers stand up the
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

/// Register `burner` under `wallet` in the registry and CREATE2-deploy
/// `wallet`'s `BurnerProxy` through the factory. Returns the proxy bound to
/// the burner signer so the caller can `executeBatch` straight away. The
/// proxy is funded with whatever `value` is passed (0 by default; the M3
/// flow funds via `fundAndRegister`, but tests typically don't need ETH on
/// the proxy because `createListing` payments — stake top-ups — are
/// optional and stake is deposited separately via `depositStake`).
export async function setupBurnerProxy(
  registry: BurnerRegistry,
  factory: BurnerProxyFactory,
  wallet: HardhatEthersSigner,
  burner: HardhatEthersSigner,
  opts?: { fundWei?: bigint },
): Promise<{ proxy: BurnerProxy; proxyAddr: string }> {
  await registry
    .connect(wallet)
    .fundAndRegister(burner.address, { value: opts?.fundWei ?? 0n });
  await factory.connect(burner).deployProxy(burner.address);
  const proxyAddr = await factory.predictProxyAddress(burner.address);
  const proxy = (await ethers.getContractAt(
    "BurnerProxy",
    proxyAddr,
    burner,
  )) as BurnerProxy;
  return { proxy, proxyAddr };
}

/// Tuple matching the M4 `createListing` ABI ordering (iv between inputProof
/// and metaEvidenceURI). Kept explicit so test call sites read in the same
/// order as the Solidity function signature.
export type CreateListingArgs = [
  title: string,
  priceCentsUSD: bigint,
  copies: number,
  releaseStrategy: number,
  numCopies: bigint,
  inputKeyCt: string,
  inputProof: string,
  iv: string,
  metaEvidenceURI: string,
];

/// A deterministic non-zero `bytes12` IV for tests that don't care about the
/// IV's value but want a non-trivial witness in storage. Matches the
/// roadmap's suggested example (`0x000000000000000000000001`).
export const TEST_IV: string = "0x000000000000000000000001";

/// All-zero `bytes12` IV. Useful for tests that want to verify the field is
/// stored exactly as passed.
export const ZERO_IV: string = "0x000000000000000000000000";

/// Route a `createListing` call through `proxy.executeBatch` — the only
/// shape `FHEListingsGate` accepts after M4. Any ETH supplied through
/// `opts.value` is forwarded as `msg.value` to `createListing` (and the
/// outer batch is paid the same amount so it has the funds to forward).
export async function createListingViaProxy(
  listingsGate: FHEListingsGate,
  proxy: BurnerProxy,
  burner: HardhatEthersSigner,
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
/// respective contract.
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
