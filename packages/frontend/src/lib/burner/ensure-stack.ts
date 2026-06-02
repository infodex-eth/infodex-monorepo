// Buyer burner-stack onboarding (B3).
//
// The buyer is wallet-direct for every dispute action EXCEPT `appeal`:
// `FHEListingsGate.appeal` resolves the appellant through `_resolveWallet()`,
// which requires `msg.sender` to be a *registered* `BurnerProxy`. A buyer who
// bought + raised wallet-direct therefore has to onboard the same burner stack
// a publisher's first listing sets up before they can appeal.
//
// This factors out exactly the registry-register + proxy-deploy steps the
// publish flow runs inline (`commitListing` steps 1 & 3 in
// `lib/publish/use-publish-flow.ts`), with none of the listing machinery. It is
// kept in `lib/burner` (not `lib/purchase`) so a future seller-side dispute UI
// can reuse it, and it reads the registry/proxy state directly rather than
// importing `lib/publish`'s `makeRegistryStateReader` — pulling `lib/publish`
// into `lib/burner` would invert the dependency direction and risk a cycle
// (`lib/publish` already imports `lib/burner`).
//
// Idempotent: it reads state first and only sends the txs that are missing.
// After it resolves, `BurnerRegistry.burnerOwner(burner) == walletAddr`, which
// equals `escrow.buyer` (sealed wallet-direct at `buyListing`), so the appeal's
// `_resolveWallet()` / loser checks pass.

import type { Address, Chain, Hex, PublicClient, WalletClient } from "viem";

import { BurnerProxyFactory, BurnerRegistry } from "@/contracts";

import {
  createBurnerBroadcaster,
  encodeFactoryDeployProxy,
  encodeFundAndRegister,
  predictProxyAddress,
  signRegisterBurner,
  type Burner,
} from "@/lib/burner";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Gas ceiling for the burner's `deployProxy` broadcast. Mirrors the publish
 *  flow's `BURNER_DEPLOY_PROXY_GAS_LIMIT`; duplicated here so `lib/burner` does
 *  not import `lib/publish` for a constant (the same cycle-avoidance rationale
 *  `lib/listings/manage.ts` uses for `RELIST_TURBO_TOPUP_GAS_LIMIT`). */
export const ENSURE_DEPLOY_PROXY_GAS_LIMIT = 300_000n;

/** Safety buffer added to the wallet popup `value`. 0.001 ETH — residual stays
 *  on the burner for the eventual appeal-stake top-up. */
export const ENSURE_STACK_WALLET_BUFFER_WEI = 1_000_000_000_000_000n;

export interface EnsureBurnerStackDeps {
  readonly burner: Burner;
  readonly walletClient: WalletClient;
  readonly walletAddr: Address;
  readonly walletChain: Chain;
  readonly publicClient: PublicClient;
  readonly chainId: number;
}

/** Coarse progress for the onboarding sub-flow. `registering` is the
 *  register-and-fund wallet popup (the common first-time path); `funding` is the
 *  raw gas-funding wallet popup on the rare already-registered-but-undeployed
 *  branch; `deploying` is the burner-signed proxy deploy. */
export type EnsureStackPhase =
  | { kind: "checking" }
  | { kind: "registering" }
  | { kind: "funding" }
  | { kind: "deploying" };

export interface EnsureBurnerStackResult {
  readonly proxyAddr: Address;
  /** True when the burner was already registered AND the proxy already
   *  deployed — zero transactions were sent. */
  readonly alreadyReady: boolean;
  /** Present when a wallet popup ran (register, or a raw gas top-up). */
  readonly fundTxHash?: Hex;
  /** Present when the proxy was deployed this call. */
  readonly deployProxyTxHash?: Hex;
}

/** Ensure the connected wallet's burner is registered and its `BurnerProxy` is
 *  deployed so `FHEListingsGate.appeal` can resolve the buyer as appellant.
 *  Idempotent. Sizes the wallet popup for the proxy-deploy gas only — the
 *  appeal stake itself is topped up later by `executeBurnerBatch`. */
export async function ensureBurnerStack(
  deps: EnsureBurnerStackDeps,
  onPhase: (p: EnsureStackPhase) => void = () => undefined
): Promise<EnsureBurnerStackResult> {
  const { burner, walletClient, walletAddr, walletChain, publicClient, chainId } = deps;
  const burnerAddr = burner.address;

  const proxyAddr = predictProxyAddress({
    burnerEOA: burnerAddr,
    factoryAddress: BurnerProxyFactory.address as Address,
  });

  onPhase({ kind: "checking" });
  const [owner, code] = await Promise.all([
    publicClient.readContract({
      address: BurnerRegistry.address as Address,
      abi: BurnerRegistry.abi,
      functionName: "burnerOwner",
      args: [burnerAddr],
    }) as Promise<Address>,
    publicClient.getCode({ address: proxyAddr }),
  ]);

  const needRegister = owner.toLowerCase() === ZERO_ADDRESS;
  const needDeploy = !code || code === "0x";

  if (!needRegister && !needDeploy) {
    return { proxyAddr, alreadyReady: true };
  }

  // Forward enough for the burner to broadcast its own `deployProxy`.
  // `fundAndRegister` forwards `msg.value` to the burner EOA (M3 carry-forward),
  // so the burner is funded by the register popup; the rare already-registered-
  // but-undeployed branch uses a raw transfer instead.
  const fees = await publicClient.estimateFeesPerGas();
  const { maxFeePerGas } = fees;
  if (typeof maxFeePerGas !== "bigint") {
    throw new Error("ensureBurnerStack: estimateFeesPerGas did not return EIP-1559 fees");
  }
  const fundWei = maxFeePerGas * ENSURE_DEPLOY_PROXY_GAS_LIMIT + ENSURE_STACK_WALLET_BUFFER_WEI;

  let fundTxHash: Hex | undefined;
  if (needRegister) {
    const sig = await signRegisterBurner({
      burner,
      wallet: walletAddr,
      registryAddress: BurnerRegistry.address as Address,
      chainId,
    });
    onPhase({ kind: "registering" });
    fundTxHash = await walletClient.sendTransaction({
      account: walletAddr,
      chain: walletChain,
      to: BurnerRegistry.address as Address,
      value: fundWei,
      data: encodeFundAndRegister({ burnerEOA: burnerAddr, sig }),
    });
    await publicClient.waitForTransactionReceipt({ hash: fundTxHash });
  } else if (needDeploy) {
    // Registered already (e.g. the buyer once published) but the proxy is
    // missing — fund the burner's deploy gas with a raw transfer. This is not a
    // registration, so emit `funding`, not `registering`.
    onPhase({ kind: "funding" });
    fundTxHash = await walletClient.sendTransaction({
      account: walletAddr,
      chain: walletChain,
      to: burnerAddr,
      value: fundWei,
    });
    await publicClient.waitForTransactionReceipt({ hash: fundTxHash });
  }

  let deployProxyTxHash: Hex | undefined;
  if (needDeploy) {
    onPhase({ kind: "deploying" });
    const broadcaster = await createBurnerBroadcaster({ burner, publicClient, chainId });
    const { hash } = await broadcaster.send({
      to: BurnerProxyFactory.address as Address,
      value: 0n,
      data: encodeFactoryDeployProxy({ burnerEOA: burnerAddr }),
      gas: ENSURE_DEPLOY_PROXY_GAS_LIMIT,
    });
    deployProxyTxHash = hash;
    await publicClient.waitForTransactionReceipt({ hash });
  }

  return { proxyAddr, alreadyReady: false, fundTxHash, deployProxyTxHash };
}
