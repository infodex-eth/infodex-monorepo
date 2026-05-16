import { createContext, type ComponentChildren } from "preact";
import { useWallet } from "./viem-wallet-provider";
import { useChain } from "./chain-provider";
import { useContext, useEffect, useState } from "preact/hooks";
import {
  TurboFactory,
  type EthereumWalletAdapter,
  type TurboAuthenticatedClient,
  type TurboAuthenticatedConfiguration,
} from "@ardrive/turbo-sdk/web";
import { featuresFor } from "@/lib/chain-config";
import { sepolia } from "viem/chains";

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

    const walletAdapter: EthereumWalletAdapter = {
      getSigner: () => ({
        provider: {} as any,

        getAddress: async () => address,
        signMessage: async (message: string | Uint8Array) => {
          return await wallet.signMessage({
            account: address as `0x${string}`,
            message: typeof message === "string" ? message : { raw: message },
          });
        },
        sendTransaction: async (tx: any) => {
          const hash = await wallet.sendTransaction({
            account: address as `0x${string}`,
            chain,
            to: tx.to as `0x${string}`,
            value: tx.value ? BigInt(tx.value.toString()) : undefined,
            data: tx.data as `0x${string}` | undefined,
          });

          return { hash } as any;
        },
      }),
    };

    // 1. Set up the base config
    const turboConfig: TurboAuthenticatedConfiguration = {
      walletAdapter: walletAdapter,
      token: "ethereum",
    };

    // 2. If the user is on Sepolia (chain ID 11155111), inject testnet settings
    if (chain.id === sepolia.id || chain.testnet) {
      // Use viem's default RPC for the current chain, or a fallback
      turboConfig.gatewayUrl = "https://sepolia.gateway.tenderly.co";

      // REQUIRED: Point the SDK to AR.IO Dev services for testnets
      turboConfig.paymentServiceConfig = { url: "https://payment.ardrive.dev" };
      turboConfig.uploadServiceConfig = { url: "https://upload.ardrive.dev" };
    }

    // 3. Initialize Turbo authenticated client
    const turbo = TurboFactory.authenticated(turboConfig);

    setTurboClient(turbo);
  }, [wallet, address, chain.id]);

  return <TurboContext.Provider value={turboClient}>{children}</TurboContext.Provider>;
}

export function useTurbo() {
  return useContext(TurboContext);
}
