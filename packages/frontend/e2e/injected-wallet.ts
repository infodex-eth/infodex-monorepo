// Injected EIP-1193 wallet for the e2e harness (M16.2).
//
// The app reads a legacy `window.ethereum` provider and auto-reconnects from
// `localStorage` (see `viem-wallet-provider.tsx` / `chain-provider.tsx`). We
// satisfy that surface WITHOUT bundling viem into the page:
//
//   - Node side (`createInjectedWallet`): a viem local account + http(RPC)
//     wallet client implements the EIP-1193 method set — accounts, chainId,
//     personal_sign, eth_signTypedData_v4 (the burner-derivation path), and
//     eth_sendTransaction (the publish funding tx). Everything else falls
//     through to the Sepolia RPC.
//   - Page side (`INJECT_PROVIDER_FN`): a thin `window.ethereum` shim, installed
//     via `addInitScript`, forwards every `request({method, params})` to a
//     Playwright-exposed Node binding. It also seeds `localStorage` before the
//     app mounts so the wallet provider auto-reconnects.
//
// Keeping all crypto Node-side means the injected signature is byte-identical
// to a direct `account.signTypedData(...)` — the property the smoke test
// exploits to assert the rendered burner address matches an independently
// computed one.

import {
  createWalletClient,
  hexToBigInt,
  http,
  toHex,
  type Address,
  type Hex,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { E2E_CHAIN_ID, E2E_RPC_URL } from "./env";

export interface InjectedWallet {
  readonly address: Address;
  readonly account: PrivateKeyAccount;
  /** Local-account wallet client (Sepolia + http RPC) for raw on-chain writes
   *  from specs that bypass the UI (e.g. seller `withdrawFromEscrow`, juror
   *  automation in M16.4). */
  readonly walletClient: WalletClient;
  /** EIP-1193 request handler, executed Node-side (exposed to the page). */
  request(method: string, params?: unknown[]): Promise<unknown>;
  /** Per-method call tally — lets specs assert e.g. `eth_signTypedData_v4`
   *  was actually served. Live object, mutated in-place by `request`. */
  readonly calls: Readonly<Record<string, number>>;
}

async function signTyped(account: PrivateKeyAccount, typed: any): Promise<Hex> {
  // viem's wallet-client `signTypedData` serializes with `EIP712Domain` in
  // `types`; the local-account signer re-derives it from `domain` and rejects
  // a duplicate, so strip it. `chainId` may arrive as a hex string — coerce.
  const types: Record<string, unknown> = { ...(typed.types ?? {}) };
  delete types.EIP712Domain;
  const domain = { ...(typed.domain ?? {}) };
  if (typeof domain.chainId === "string") domain.chainId = Number(domain.chainId);
  return account.signTypedData({
    domain,
    types: types as any,
    primaryType: typed.primaryType,
    message: typed.message,
  });
}

export function createInjectedWallet(privateKey: Hex): InjectedWallet {
  const account = privateKeyToAccount(privateKey);
  const walletClient = createWalletClient({
    account,
    chain: sepolia,
    transport: http(E2E_RPC_URL),
  });
  const calls: Record<string, number> = {};
  const chainIdHex = toHex(E2E_CHAIN_ID);

  async function request(method: string, params: unknown[] = []): Promise<unknown> {
    calls[method] = (calls[method] ?? 0) + 1;
    switch (method) {
      case "eth_requestAccounts":
      case "eth_accounts":
        return [account.address];
      case "eth_chainId":
        return chainIdHex;
      case "net_version":
        return String(E2E_CHAIN_ID);
      // Single-chain harness — the app only ever asks to switch to Sepolia,
      // which we are already on, so accept silently.
      case "wallet_switchEthereumChain":
      case "wallet_addEthereumChain":
        return null;
      case "personal_sign": {
        // MetaMask param order: [data, address].
        const [data] = params as [Hex, Address];
        return account.signMessage({ message: { raw: data } });
      }
      case "eth_sign": {
        // Legacy order: [address, data].
        const [, data] = params as [Address, Hex];
        return account.signMessage({ message: { raw: data } });
      }
      case "eth_signTypedData_v4": {
        // [address, json]
        const [, json] = params as [Address, string | object];
        const typed = typeof json === "string" ? JSON.parse(json) : json;
        return signTyped(account, typed);
      }
      case "eth_sendTransaction": {
        // The app delegates the whole tx to the wallet; viem fills nonce/fees
        // from the RPC, signs locally, and broadcasts via eth_sendRawTransaction.
        const [tx] = params as [Record<string, Hex | undefined>];
        return walletClient.sendTransaction({
          account,
          chain: sepolia,
          to: (tx.to ?? null) as Address | null,
          data: tx.data as Hex | undefined,
          value: tx.value ? hexToBigInt(tx.value) : undefined,
          gas: tx.gas ? hexToBigInt(tx.gas) : undefined,
        });
      }
      default:
        // Reads (eth_call, eth_getBalance, eth_blockNumber, receipts, fee
        // history, …) go straight to the RPC node.
        return walletClient.request({ method: method as any, params: params as any });
    }
  }

  return { address: account.address, account, walletClient, request, calls };
}

/** Seed shape passed to the page-side init script (must be JSON-serializable —
 *  it crosses the Playwright boundary). */
export interface InjectSeed {
  address: string;
  selectedChain: string;
  /** Name of the Playwright-exposed Node binding on `window`. */
  rpcBinding: string;
}

/**
 * Page-side provider installer. Runs (serialized) BEFORE any app script on
 * every navigation via `addInitScript`. MUST be a pure function with no
 * outer-scope references — closures do not cross into the page.
 */
export const INJECT_PROVIDER_FN = (seed: InjectSeed): void => {
  // Pre-seed localStorage so the wallet provider auto-reconnects and the
  // chain provider boots on Sepolia (FHE-write enabled) before first render.
  try {
    window.localStorage.setItem("connectedAddress", seed.address);
    window.localStorage.setItem("selectedChain", seed.selectedChain);
  } catch {
    // Storage may be unavailable on about:blank — the real navigation re-runs.
  }

  const rpc = (method: string, params: unknown[]): Promise<unknown> =>
    (window as unknown as Record<string, (m: string, p: unknown[]) => Promise<unknown>>)[
      seed.rpcBinding
    ](method, params);

  const listeners: Record<string, Array<(...a: unknown[]) => void>> = {};

  const provider = {
    isMetaMask: true,
    isE2E: true,
    request(args: { method: string; params?: unknown[] }): Promise<unknown> {
      return rpc(args.method, (args.params as unknown[]) ?? []);
    },
    on(event: string, handler: (...a: unknown[]) => void) {
      if (!listeners[event]) listeners[event] = [];
      listeners[event].push(handler);
      return provider;
    },
    removeListener(event: string, handler: (...a: unknown[]) => void) {
      listeners[event] = (listeners[event] || []).filter((h) => h !== handler);
      return provider;
    },
    // Some libraries probe the legacy enable() entry point.
    enable(): Promise<unknown> {
      return rpc("eth_requestAccounts", []);
    },
  };

  Object.defineProperty(window, "ethereum", {
    value: provider,
    configurable: true,
    writable: false,
  });
};
