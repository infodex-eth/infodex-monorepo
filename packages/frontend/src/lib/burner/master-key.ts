// Master key derivation for the infodex burner.
//
// One master per `{wallet, chainId}` pair. The wallet signs a fixed
// EIP-712 typed-data document; the resulting signature is HKDF-extracted
// into a 32-byte master from which the burner private key is derived
// (see `burner-signer.ts`). The signature is deterministic for a given
// (wallet, message) pair, so re-deriving on a fresh device yields the
// same master, burner, and proxy address.
//
// The master is cached in memory only — it never touches disk. M2 will
// wire the wallet provider to call `clearMasterCache` on disconnect /
// chain switch so the cached value stays scoped to the live connection.

import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes, type Address, type Hex } from "viem";

/** EIP-712 domain. `version` and `name` are fixed per spec; chainId
 *  binds the master to a single chain so per-chain burners are isolated. */
export const eip712Domain = (chainId: number) =>
  ({
    name: "infodex",
    version: "1",
    chainId,
  }) as const;

/** EIP-712 types. Single struct `Burner { string purpose }`. */
export const EIP712_TYPES = {
  Burner: [{ name: "purpose", type: "string" }],
} as const;

export const EIP712_PRIMARY_TYPE = "Burner" as const;

/** EIP-712 message. Fixed so the signature is deterministic per wallet. */
export const EIP712_MESSAGE = {
  purpose: "Derive infodex burner key",
} as const;

/** HKDF salt — versioned so we can rotate the derivation in future. */
export const MASTER_HKDF_SALT = new TextEncoder().encode("infodex-master-v1");
export const MASTER_HKDF_INFO = new TextEncoder().encode("master");
export const MASTER_LENGTH = 32;

const cacheKeyOf = (wallet: Address, chainId: number) => `${wallet.toLowerCase()}-${chainId}`;

const masterCache = new Map<string, Uint8Array>();

/** Structural shape of the minimum WalletClient surface we use. */
export interface SignTypedDataFn {
  (args: {
    account: Address;
    domain: { name: string; version: string; chainId: number };
    types: typeof EIP712_TYPES;
    primaryType: typeof EIP712_PRIMARY_TYPE;
    message: typeof EIP712_MESSAGE;
  }): Promise<Hex>;
}

/** Derive HKDF master from an already-collected wallet signature. Pure;
 *  exported as a test seam and reused by `deriveMaster`. */
export function masterFromSignature(signature: Hex): Uint8Array {
  const sigBytes = hexToBytes(signature);
  return hkdf(sha256, sigBytes, MASTER_HKDF_SALT, MASTER_HKDF_INFO, MASTER_LENGTH);
}

/** Derive (or fetch from cache) the master key for `{wallet, chainId}`.
 *  Triggers `eth_signTypedData_v4` on first call; subsequent calls
 *  return the cached master without prompting. */
export async function deriveMaster({
  signTypedData,
  wallet,
  chainId,
}: {
  signTypedData: SignTypedDataFn;
  wallet: Address;
  chainId: number;
}): Promise<Uint8Array> {
  const key = cacheKeyOf(wallet, chainId);
  const cached = masterCache.get(key);
  if (cached) return cached;

  const signature = await signTypedData({
    account: wallet,
    domain: eip712Domain(chainId),
    types: EIP712_TYPES,
    primaryType: EIP712_PRIMARY_TYPE,
    message: EIP712_MESSAGE,
  });

  const master = masterFromSignature(signature);
  masterCache.set(key, master);
  return master;
}

export function getCachedMaster(wallet: Address, chainId: number): Uint8Array | null {
  return masterCache.get(cacheKeyOf(wallet, chainId)) ?? null;
}

/** Clear the master cache. With no args, clears everything. */
export function clearMasterCache(wallet?: Address, chainId?: number): void {
  if (wallet === undefined || chainId === undefined) {
    masterCache.clear();
    return;
  }
  masterCache.delete(cacheKeyOf(wallet, chainId));
}
