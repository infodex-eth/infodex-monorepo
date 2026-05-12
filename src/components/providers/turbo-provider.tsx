import { createContext, type ComponentChildren } from "preact";
import { useWallet } from "./viem-wallet-provider";
import { useChain } from "./chain-provider";
import { useContext, useEffect, useState } from "preact/hooks";
import { TurboFactory, type TurboAuthenticatedClient } from "@ardrive/turbo-sdk/web";
import { featuresFor } from "@/lib/chain-config";

const TurboContext = createContext<TurboAuthenticatedClient | null>(null);

export function TurboProvider({ children }: { children: ComponentChildren }) {
  const { wallet, address } = useWallet();
  const { chain } = useChain();
  const [turboClient, setTurboClient] = useState<TurboAuthenticatedClient | null>(null);

  useEffect(() => {
    // Skip Turbo entirely on chains that aren't wired up to it (e.g. the
    // local Hardhat node). Turbo only accepts payments on chains it knows
    // about, and there is no public local Turbo node to point at.
    if (!wallet || !address || !featuresFor(chain.id).turboEnabled) {
      setTurboClient(null);
      return;
    }

    const walletAdapter = {
      getSigner: () => ({
        getAddress: async () => address,
        signMessage: async (message: string | Uint8Array) => {
          return await wallet.signMessage({
            account: address as `0x${string}`,
            message: typeof message === "string" ? message : { raw: message },
          });
        },
      }),
    };

    // Initialize Turbo authenticated client
    const turbo = TurboFactory.authenticated({
      walletAdapter: walletAdapter as any,
      token: "ethereum",
    });

    setTurboClient(turbo);
  }, [wallet, address, chain.id]);

  return <TurboContext.Provider value={turboClient}>{children}</TurboContext.Provider>;
}

export function useTurbo() {
  return useContext(TurboContext);
}
