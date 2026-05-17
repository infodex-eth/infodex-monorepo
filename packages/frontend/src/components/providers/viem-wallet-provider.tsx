import { createContext, type ComponentChildren } from "preact";
import {
  useContext,
  useState,
  useEffect,
  useMemo,
} from "preact/hooks";
import {
  createWalletClient,
  custom,
  type WalletClient,
  type Address,
} from "viem";
import { localhost } from "viem/chains";
import { useChain } from "./chain-provider";
import { HARDHAT_ADD_ETHEREUM_CHAIN_PARAMS } from "@/lib/chain-config";
import { clearBurnerCaches } from "@/lib/burner";

const WalletContext = createContext<{
  initializing: boolean;
  address: Address | null;
  wallet: WalletClient | null;
  isConnected: boolean;
  isConnecting: boolean;
  connect: () => Promise<void>;
  disconnect: () => void;
} | null>(null);

export function WalletProvider({
  children,
}: {
  children: ComponentChildren;
}) {
  const { chain } = useChain();
  const [initializing, setInitializing] = useState(true);
  const [wallet, setWallet] = useState<WalletClient | null>(null);
  const [address, setAddress] = useState<Address | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);

  // Auto-reconnect on page reload
  // Runs only once when the app loads, uses localStorage + injected provider
  useEffect(() => {
    const savedAddress = localStorage.getItem("connectedAddress");
    if (!savedAddress || !window.ethereum) {
      setInitializing(false);
      return;
    }

    const client = createWalletClient({
      chain: chain,
      transport: custom(window.ethereum),
    });

    client
      .getAddresses()
      .then(([addr]) => {
        if (addr && addr.toLowerCase() === savedAddress.toLowerCase()) {
          setWallet(client);
          setAddress(addr);
        } else {
          localStorage.removeItem("connectedAddress");
        }
      })
      .catch(() => {
        localStorage.removeItem("connectedAddress");
      })
      .finally(() => setInitializing(false));
  }, [chain]);

  const connect = async () => {
    if (!window.ethereum) {
      alert(
        "No injected wallet found. Please install MetaMask, Brave Wallet, or Rabby."
      );
      return;
    }

    setIsConnecting(true);
    try {
      await window.ethereum.request({
        method: "eth_requestAccounts",
      });

      // Try to switch network to the selected one. If the chain isn't yet
      // known to the wallet (code 4902), proactively add it. We currently
      // only auto-add the local Hardhat network; mainnet/sepolia are well
      // known and don't need adding.
      try {
        await window.ethereum.request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId: `0x${chain.id.toString(16)}` }],
        });
      } catch (switchError: any) {
        const code = switchError?.code ?? switchError?.data?.originalError?.code;
        if (code === 4902 && chain.id === localhost.id) {
          try {
            await window.ethereum.request({
              method: "wallet_addEthereumChain",
              params: [HARDHAT_ADD_ETHEREUM_CHAIN_PARAMS],
            });
            await window.ethereum.request({
              method: "wallet_switchEthereumChain",
              params: [{ chainId: `0x${chain.id.toString(16)}` }],
            });
          } catch (addError) {
            console.error("Failed to add Hardhat network:", addError);
          }
        } else {
          console.error("Failed to switch chain:", switchError);
        }
      }

      const client = createWalletClient({
        chain: chain,
        transport: custom(window.ethereum),
      });

      const [userAddress] = await client.getAddresses();

      setWallet(client);
      setAddress(userAddress);
      localStorage.setItem("connectedAddress", userAddress);
    } catch (err: any) {
      if (err.code !== 4001)
        console.error("Connection rejected:", err); // 4001 = user cancelled
    } finally {
      setIsConnecting(false);
    }
  };

  const disconnect = () => {
    setWallet(null);
    setAddress(null);
    localStorage.removeItem("connectedAddress");
    // Drop all cached burner/master material when the wallet disconnects.
    // Reconnecting must re-prompt for the EIP-712 derivation per the
    // listing-creation-flow spec ("disconnect clears the burner;
    // reconnect re-prompts").
    //
    // We call the unscoped form (no wallet/chain) because:
    //   1. The wallet provider tracks at most one connected wallet, so
    //      "clear everything that belongs to the just-disconnected
    //      session" reduces to "clear everything".
    //   2. Cross-chain caches keyed by {wallet, chainId} for the same
    //      wallet are also stale after a disconnect (the user might
    //      reconnect a different wallet next), and the cost of
    //      re-prompting is one EIP-712 signature per chain.
    clearBurnerCaches();
  };

  // Prevent unnecessary re-renders
  const value = useMemo(
    () => ({
      initializing,
      address,
      wallet,
      isConnected: !!address,
      isConnecting,
      connect,
      disconnect,
    }),
    [address, wallet, isConnecting, initializing]
  );

  return (
    <WalletContext.Provider value={value}>
      {children}
    </WalletContext.Provider>
  );
}

export function useWallet() {
  const context = useContext(WalletContext);
  if (context === null) {
    throw new Error("useWallet must be used within WalletProvider");
  }
  return context;
}
