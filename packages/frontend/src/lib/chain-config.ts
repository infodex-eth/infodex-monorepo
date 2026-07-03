// Single source of truth for per-chain config and feature flags.
//
// The chain selector in the UI exposes mainnet, sepolia, and the Hardhat
// node (chainId 31337). Some features (Chainlink price feed, Turbo bundler
// payments, FHE writes) are not available on every chain. This module
// centralizes those decisions so the rest of the app can call
// featuresFor(chainId) instead of branching on chain identity.

import { mainnet, sepolia, localhost } from "viem/chains";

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
   * (`https://payment.ardrive.io`) for mainnet, dev (`https://payment.ardrive.dev`)
   * for Sepolia. `null` where `turboEnabled` is false. Consumed by `lib/publish/turbo.ts`.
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
    // Multiple browser-CORS-friendly public nodes so the viem fallback() in
    // useViem (and every other rpcUrlsFor consumer) can fail over when node 0
    // is down — no single-RPC pin on the money path. publicnode demoted to
    // last-resort (M28): its Sepolia twin hard-403s browsers at slot 0, so
    // both lists park it at the end (the block looks IP/WAF-scoped and can
    // recover — kept as fallback, not dropped).
    rpcUrls: [
      "https://eth.llamarpc.com",
      "https://eth.drpc.org",
      "https://rpc.ankr.com/eth",
      "https://ethereum-rpc.publicnode.com",
    ],
  },
  [sepolia.id]: {
    ethUsdFeedAddress: "0x694AA1769357215DE4FAC081bf1f309aDC325306",
    turboEnabled: true,
    // ArDrive's dev/staging Payment Service (the only one that credits
    // Sepolia ETH). It dropped out of DNS in 2026-07 (dangling CloudFront
    // CNAME) with no announced replacement — the env override lets a
    // successor endpoint ship as config. Free-tier publishes don't touch it
    // (see `runPreflight` step 10 / `resumeUpload`).
    turboPaymentBaseUrl: import.meta.env.VITE_TURBO_PAYMENT_URL || "https://payment.ardrive.dev",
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
      // All browser-CORS-friendly, tried in order via viem fallback() so a down
      // node 0 fails over instead of breaking the money path. (Dropped
      // rpc.sepolia.org — CORS-blocked in browsers; sepolia.drpc.org replaces
      // it, already trusted in the e2e fallback list.) publicnode demoted to
      // last-resort (M28): it hard-403s browsers, so at slot 0 every read paid
      // a wasted round-trip + a red console line per fetch before fallback()
      // recovered on drpc. The block looks IP/WAF-scoped (curl from a VM gets
      // 200) and can recover — kept as the final fallback, not dropped.
      "https://sepolia.drpc.org",
      "https://rpc.ankr.com/eth_sepolia",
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
