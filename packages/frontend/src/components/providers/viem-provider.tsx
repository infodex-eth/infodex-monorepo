import { createCachedSdk, type CachedSdk } from "@/lib/sdk-cacher";
import { rpcUrlsFor } from "@/lib/chain-config";
import { createResilientTransport, probeRpcHealth } from "@/lib/rpc-health";
import { createContext, type ComponentChildren } from "preact";
import { useContext, useEffect, useMemo, useRef } from "preact/hooks";
import { createPublicClient, type PublicClient } from "viem";
import { useChain } from "./chain-provider";
import { useWallet } from "./viem-wallet-provider";

// 1. Create the Context object
const ViemContext = createContext<CachedSdk<PublicClient> | null>(null);

export function ViemProvider({ children }: { children: ComponentChildren }) {
  const { chain } = useChain();
  const { provider, walletChainId } = useWallet();

  // Wallet-first reads: when a wallet is connected AND actually on the app
  // chain, reads route through it before any public endpoint (independent
  // quota, trustworthy state — the free public endpoints intermittently serve
  // empty state; see src/lib/rpc-health.ts). Held in a ref consulted PER
  // REQUEST by the resilient transport so connect/disconnect/wallet-chain
  // switches never rebuild the client — a rebuild would reset every
  // `[client]`-keyed feed (use-listings and friends). The transport re-checks
  // eth_chainId per request, so a momentarily stale ref only means one read
  // falls back to the public list.
  const walletRef = useRef<Eip1193Provider | null>(null);
  useEffect(() => {
    walletRef.current = provider && walletChainId === chain.id ? provider : null;
  }, [provider, walletChainId, chain]);

  // 2. Initialize the client inside useMemo — created ONCE per selected chain,
  // never per render. The transport uses ONLY the explicit per-chain URLs (the
  // trailing no-arg http() was dropped in M21.0: it resolves to viem/chains'
  // default Sepolia RPC = thirdweb's endpoint, which caps eth_getLogs at a 10k
  // range and reappeared as a fallback even when our explicit URLs would have
  // served the request). An unsupported chain with no URLs surfaces a clear
  // per-request error instead.
  const publicClient = useMemo(() => {
    const rawSdk = createPublicClient({
      batch: { multicall: true },
      chain: chain,
      transport: createResilientTransport({
        chainId: chain.id,
        urls: rpcUrlsFor(chain.id),
        getWalletProvider: () => walletRef.current,
      }),
    });
    return createCachedSdk(rawSdk, `viem-${chain.id}`);
  }, [chain]);

  // Boot probe: prime per-endpoint health verdicts (persisted in
  // localStorage["rpc-health:<chainId>"]) so the first reads start from
  // last-known-good ordering. Throttled/deduped inside rpc-health; no-op on
  // localhost (nothing provably deployed).
  useEffect(() => {
    void probeRpcHealth(chain.id);
  }, [chain]);

  return <ViemContext.Provider value={publicClient}>{children}</ViemContext.Provider>;
}

export function useViem() {
  const client = useContext(ViemContext);

  // 3. Safety check: ensure the hook is used inside the Provider
  if (client === null) {
    throw new Error("useViem must be used within a ViemProvider");
  }

  return client;
}
