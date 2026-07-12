// Single source of truth for per-chain config and feature flags.
//
// The chain selector in the UI exposes mainnet, sepolia, and the Hardhat
// node (chainId 31337). Some features (Chainlink price feed, Turbo bundler
// payments, FHE writes) are not available on every chain. This module
// centralizes those decisions so the rest of the app can call
// featuresFor(chainId) instead of branching on chain identity.

import { mainnet, sepolia, localhost } from "viem/chains";

import { BurnerProxyFactory, BurnerRegistry, FHEListingsGate, JurorCourt } from "@/contracts";

export type SupportedChainId =
  | typeof mainnet.id
  | typeof sepolia.id
  | typeof localhost.id;

export type ChainFeatures = {
  /** Chainlink AggregatorV3 ETH/USD feed. null => no on-chain price source. */
  ethUsdFeedAddress: `0x${string}` | null;
  /** Whether Turbo (Arweave bundler) is reachable / accepts payments here. */
  turboEnabled: boolean;
  /**
   * Base URL of Turbo's Payment Service for this chain. Production
   * (`https://payment.ardrive.io`) for mainnet; null on Sepolia since ArDrive's
   * dev service (`payment.ardrive.dev`, the only one crediting Sepolia ETH)
   * went DNS-dead in 2026-07. null alongside `turboEnabled: true` means
   * "uploads work, payment features (balance / cost quote / top-up) don't".
   * Consumed by `lib/publish/turbo.ts`.
   */
  turboPaymentBaseUrl: string | null;
  /**
   * Whether browser-side FHE writes (createListing / castVote) can be
   * exercised end-to-end. Only true on Sepolia, where Zama's hosted relayer
   * is available. Mainnet has no FHE deployment yet; Hardhat node has no
   * relayer and no precompile mocks outside of in-process Mocha tests.
   */
  fheWritesEnabled: boolean;
  /** Human-readable label for the chain dropdown. */
  label: string;
  /** RPC URLs tried in order via viem fallback transport. */
  rpcUrls: readonly string[];
};

const FEATURES: Record<SupportedChainId, ChainFeatures> = {
  [mainnet.id]: {
    ethUsdFeedAddress: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
    turboEnabled: true,
    turboPaymentBaseUrl: "https://payment.ardrive.io",
    fheWritesEnabled: false,
    label: "Ethereum (Mainnet)",
    // Multiple browser-CORS-friendly public nodes, ordered by trust — the
    // resilient transport (src/lib/rpc-health.ts) health-orders this list at
    // request time and fails over past endpoints that error OR lie (HTTP 200
    // with `"result":"0x"` for known-deployed contracts), so no single-RPC pin
    // on the money path. Curl-vetted 2026-07-08 (eth_chainId + eth_getCode of
    // the Chainlink feed ×3 + latestRoundData eth_call + CORS preflight with
    // the production origin): tenderly + onfinality clean; rpc.ankr.com
    // REMOVED (keyless access decommissioned — hard "Unauthorized … API key"
    // error on every call); llamarpc was hard-down (Cloudflare 521) at vet
    // time, demoted from slot 0 to guarded tail capacity; publicnode stays
    // last (its Sepolia twin hard-403s some browsers — the block looks
    // IP/WAF-scoped and can recover, so kept as final fallback, not dropped).
    rpcUrls: [
      "https://mainnet.gateway.tenderly.co",
      "https://eth.api.onfinality.io/public",
      "https://eth.drpc.org",
      "https://eth.llamarpc.com",
      "https://ethereum-rpc.publicnode.com",
    ],
  },
  [sepolia.id]: {
    ethUsdFeedAddress: "0x694AA1769357215DE4FAC081bf1f309aDC325306",
    turboEnabled: true,
    // ArDrive's dev/staging Payment Service (payment.ardrive.dev — the only
    // one that credits Sepolia ETH) has been DNS-dead since 2026-07 (dangling
    // CloudFront CNAME) yet is still what ArDrive's docs + SDK (≤ 1.42.0)
    // reference — no successor exists. Default DISABLED so nothing fires
    // requests at a dead host: `paymentBaseFor` turns null into a descriptive
    // error on billable paths and `warmTurboSdk` skips its hosted-wallet
    // prefetch. Free-tier publishes don't touch it (see `runPreflight`
    // step 10 / `resumeUpload`). Set VITE_TURBO_PAYMENT_URL to re-enable
    // when a successor ships.
    turboPaymentBaseUrl: import.meta.env.VITE_TURBO_PAYMENT_URL || null,
    fheWritesEnabled: true,
    label: "Sepolia (Testnet)",
    rpcUrls: [
      // Env-supplied private endpoint takes priority when provided (the e2e
      // harness hands its funded RPC through here — the public defaults
      // rate-limit under the suite's read load: purchases getLogs, receipt
      // waits). Keyed URLs flow env→env only; never commit one. Heavy local use
      // (e.g. a long purchase history that fans out many windowed getLogs)
      // should set VITE_SEPOLIA_RPC_URL to a keyed endpoint to dodge the public
      // 429s — the e2e harness already does this via E2E_SEPOLIA_RPC_URL.
      // This also drives wallet-popup latency (M25.3): the pre-popup reads — live
      // price quote, burner getBalance / estimateFeesPerGas, registry — flow
      // through this list, so a 429-ing public node 0 makes the buy/receive/relist
      // popup take 10–20s to open. A keyed endpoint here cuts that to ~1–2s; the
      // public defaults below stay as fallback. See .env.example.
      ...(import.meta.env.VITE_SEPOLIA_RPC_URL ? [import.meta.env.VITE_SEPOLIA_RPC_URL] : []),
      // All browser-CORS-friendly, ordered by trust — the resilient transport
      // (src/lib/rpc-health.ts) health-orders this list at request time and
      // fails over past endpoints that error OR lie. Lying is the 2026-07-08
      // incident class: free endpoints intermittently answer HTTP 200 with
      // `"result":"0x"` for contract state their backend can't serve (while
      // reporting the current block height and correct chainId), which used to
      // render as a wiped marketplace ("No listings yet" with 26 listings
      // on-chain). Curl-vetted 2026-07-08 (eth_chainId + eth_getCode(gate) ×3
      // + sentinelLength eth_call + CORS preflight with the production
      // origin): ethpandaops, tenderly, and onfinality clean → front;
      // sepolia.drpc.org (caught returning "0x" for the deployed gate in the
      // same sweep) and 1rpc.io (same lie in earlier probes that day) demoted
      // to lie-detector-guarded tail capacity; publicnode last (hard-403s some
      // browsers at slot 0 — IP/WAF-scoped, can recover — kept as the final
      // fallback, not dropped). rpc.ankr.com REMOVED: keyless access
      // decommissioned (hard "Unauthorized … API key" error on every call).
      "https://rpc.sepolia.ethpandaops.io",
      "https://sepolia.gateway.tenderly.co",
      "https://eth-sepolia.api.onfinality.io/public",
      "https://sepolia.drpc.org",
      "https://1rpc.io/sepolia",
      "https://ethereum-sepolia-rpc.publicnode.com",
    ],
  },
  [localhost.id]: {
    ethUsdFeedAddress: null,
    turboEnabled: false,
    turboPaymentBaseUrl: null,
    fheWritesEnabled: false,
    label: "Hardhat (Local)",
    rpcUrls: ["http://127.0.0.1:8545"],
  },
};

const FALLBACK: ChainFeatures = {
  ethUsdFeedAddress: null,
  turboEnabled: false,
  turboPaymentBaseUrl: null,
  fheWritesEnabled: false,
  label: "Unsupported chain",
  rpcUrls: [],
};

export function isSupportedChainId(id: number): id is SupportedChainId {
  return id === mainnet.id || id === sepolia.id || id === localhost.id;
}

export function featuresFor(chainId: number): ChainFeatures {
  return isSupportedChainId(chainId) ? FEATURES[chainId] : FALLBACK;
}

export function rpcUrlsFor(chainId: number): readonly string[] {
  return featuresFor(chainId).rpcUrls;
}

export function chainLabel(chainId: number): string {
  return featuresFor(chainId).label;
}

/**
 * Addresses that MUST have deployed code on the given chain — the ground truth
 * for the RPC lie detector in `src/lib/rpc-health.ts`. Every read fn on these
 * contracts returns data, so an `eth_getCode` of `"0x"` for any of them, or an
 * `eth_call` to them answered with `"0x"`, is never a real chain state: it
 * proves the endpoint served from a stateless/unhealthy backend (the
 * 2026-07-08 incident class — HTTP 200, current block height, correct chainId,
 * empty state).
 *
 * Multicall3 is tracked too: the public client batches reads through it
 * (`batch.multicall`), and an empty aggregate3 envelope is equally impossible.
 * Localhost is empty by design — local redeploys legitimately change which
 * addresses hold code, so nothing is provably-deployed there.
 *
 * Addresses come from `src/contracts.ts` (the committed export of the LAST
 * deploy), the same source every app read targets — the detector tracks
 * exactly what the app reads, so the two can't drift apart.
 */
export function mustHaveCodeAddresses(chainId: number): readonly `0x${string}`[] {
  if (chainId === sepolia.id) {
    return [
      FHEListingsGate.address,
      JurorCourt.address,
      BurnerRegistry.address,
      BurnerProxyFactory.address,
      sepolia.contracts.multicall3.address,
    ];
  }
  if (chainId === mainnet.id) {
    return [FEATURES[mainnet.id].ethUsdFeedAddress!, mainnet.contracts.multicall3.address];
  }
  return [];
}

/**
 * Parameters for `wallet_addEthereumChain` so MetaMask / Rabby etc. learn
 * about the local Hardhat node. Only used when the selected chain is
 * `localhost` and the wallet rejects `wallet_switchEthereumChain` with
 * code 4902 (chain not added).
 */
export const HARDHAT_ADD_ETHEREUM_CHAIN_PARAMS = {
  chainId: `0x${localhost.id.toString(16)}`,
  chainName: "Hardhat",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: ["http://127.0.0.1:8545"],
  blockExplorerUrls: [],
} as const;
