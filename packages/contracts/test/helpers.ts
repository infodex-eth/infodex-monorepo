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
import { ethers } from "hardhat";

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
  const proxy = (await ethers.getContractAt(
    "BurnerProxy",
    proxyAddr,
    burner,
  )) as BurnerProxy;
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
