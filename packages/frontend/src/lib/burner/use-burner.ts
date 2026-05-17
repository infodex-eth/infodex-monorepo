// Preact hook for the InfoDEX burner.
//
// Reads `{wallet, chainId}` from the providers and exposes a lazy
// `derive()` that walks the EIP-712 prompt + HKDF chain to materialize
// the burner. Re-keys the displayed burner whenever the wallet or chain
// changes — the underlying caches in `master-key.ts` / this module are
// keyed on `${wallet}-${chainId}`, so flipping the chain dropdown reveals
// the previously cached burner if any (and re-prompts if not).
//
// Disconnecting the wallet is handled by M2: the wallet provider will
// call `clearBurnerCaches()` to scrub both caches.

import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { type Address } from "viem";
import { useChain } from "@/components/providers/chain-provider";
import { useWallet } from "@/components/providers/viem-wallet-provider";
import { featuresFor } from "@/lib/chain-config";
import {
  clearMasterCache,
  deriveMaster,
  getCachedMaster,
  type SignTypedDataFn,
} from "./master-key";
import { deriveBurner, type Burner } from "./burner-signer";

const burnerCache = new Map<string, Burner>();

const cacheKeyOf = (wallet: Address, chainId: number) => `${wallet.toLowerCase()}-${chainId}`;

export function getCachedBurner(wallet: Address, chainId: number): Burner | null {
  return burnerCache.get(cacheKeyOf(wallet, chainId)) ?? null;
}

/** Clear both the master and burner caches. M2 wires this on disconnect. */
export function clearBurnerCaches(wallet?: Address, chainId?: number): void {
  if (wallet === undefined || chainId === undefined) {
    burnerCache.clear();
    clearMasterCache();
    return;
  }
  burnerCache.delete(cacheKeyOf(wallet, chainId));
  clearMasterCache(wallet, chainId);
}

export interface UseBurner {
  /** The cached burner for the current `{wallet, chainId}`, or null. */
  burner: Burner | null;
  /** True while the wallet is showing the EIP-712 prompt. */
  isDeriving: boolean;
  /** Last derivation error (cleared on successful derive). */
  error: Error | null;
  /** Whether a burner is already cached for this `{wallet, chainId}`. */
  isCached: boolean;
  /** Whether derivation is even meaningful on the current chain. */
  isSupportedChain: boolean;
  /** Prompt the wallet and produce a burner. No-op if already cached. */
  derive: () => Promise<Burner>;
}

export function useBurner(): UseBurner {
  const { wallet, address } = useWallet();
  const { chain } = useChain();

  const isSupportedChain = featuresFor(chain.id).fheWritesEnabled;

  const key = useMemo(() => (address ? cacheKeyOf(address, chain.id) : null), [address, chain.id]);

  const [burner, setBurner] = useState<Burner | null>(() =>
    key ? (burnerCache.get(key) ?? null) : null
  );
  const [isDeriving, setIsDeriving] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  // Re-sync displayed burner when wallet or chain changes. We never
  // auto-derive here — only the user-initiated `derive()` triggers a prompt.
  useEffect(() => {
    setError(null);
    setBurner(key ? (burnerCache.get(key) ?? null) : null);
  }, [key]);

  const derive = useCallback(async (): Promise<Burner> => {
    if (!wallet || !address) {
      throw new Error("useBurner.derive: wallet not connected");
    }
    if (!isSupportedChain) {
      throw new Error("useBurner.derive: current chain does not support FHE writes");
    }
    const cacheKey = cacheKeyOf(address, chain.id);
    const cached = burnerCache.get(cacheKey);
    if (cached) {
      setBurner(cached);
      return cached;
    }

    setIsDeriving(true);
    setError(null);
    try {
      // viem's WalletClient.signTypedData type is highly overloaded; the
      // structural cast below matches the subset we actually use and
      // keeps this hook decoupled from upstream viem signature shifts.
      const signTypedData = wallet.signTypedData.bind(wallet) as unknown as SignTypedDataFn;
      const master = await deriveMaster({
        signTypedData,
        wallet: address,
        chainId: chain.id,
      });
      const next = deriveBurner(master);
      burnerCache.set(cacheKey, next);
      setBurner(next);
      return next;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      setError(err);
      throw err;
    } finally {
      setIsDeriving(false);
    }
  }, [wallet, address, chain.id, isSupportedChain]);

  return {
    burner,
    isDeriving,
    error,
    isCached: burner !== null,
    isSupportedChain,
    derive,
  };
}

/** Test-only helper for examining the in-memory master cache without
 *  going through the wallet flow. Not exported through the package
 *  barrel. */
export const _internals = {
  burnerCache,
  getCachedMaster,
};
