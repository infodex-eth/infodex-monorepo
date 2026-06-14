import { createCachedSdk, type CachedSdk } from "@/lib/sdk-cacher";
import { rpcUrlsFor } from "@/lib/chain-config";
import { createContext, type ComponentChildren } from "preact";
import { useContext, useMemo } from "preact/hooks";
import { createPublicClient, fallback, http, type PublicClient } from "viem";
import { useChain } from "./chain-provider";

// 1. Create the Context object
const ViemContext = createContext<CachedSdk<PublicClient> | null>(null);

export function ViemProvider({ children }: { children: ComponentChildren }) {
  const { chain } = useChain();

  // 2. Initialize the client inside useMemo
  // This ensures the client is only created ONCE when the app loads,
  // rather than every time this component re-renders.
  const publicClient = useMemo(() => {
    const urls = rpcUrlsFor(chain.id);
    // Use ONLY the explicit per-chain URLs. The trailing no-arg http() was
    // dropped (M21.0): it resolves to viem/chains' default Sepolia RPC =
    // thirdweb's endpoint, which caps eth_getLogs at a 10k range and reappears
    // as a fallback even when our explicit URLs would have served the request.
    // Guard the empty case so fallback([]) can't throw (unsupported chains).
    const transports = urls.length ? urls.map((url) => http(url)) : [http()];

    const rawSdk = createPublicClient({
      batch: { multicall: true },
      chain: chain,
      transport: fallback(transports),
    });
    return createCachedSdk(rawSdk, `viem-${chain.id}`);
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
