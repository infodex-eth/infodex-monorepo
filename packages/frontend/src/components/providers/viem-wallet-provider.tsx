import { createContext, type ComponentChildren } from "preact";
import {
  useContext,
  useState,
  useEffect,
  useMemo,
  useRef,
} from "preact/hooks";
import {
  createWalletClient,
  custom,
  getAddress,
  type WalletClient,
  type Address,
} from "viem";
import { localhost } from "viem/chains";
import { useChain } from "./chain-provider";
import { HARDHAT_ADD_ETHEREUM_CHAIN_PARAMS } from "@/lib/chain-config";
import { clearBurnerCaches } from "@/lib/burner";
import { useInjectedProviders } from "@/lib/wallet/eip6963";

const WalletContext = createContext<{
  initializing: boolean;
  address: Address | null;
  wallet: WalletClient | null;
  isConnected: boolean;
  isConnecting: boolean;
  connect: (detail?: EIP6963ProviderDetail) => Promise<void>;
  disconnect: () => void;
} | null>(null);

export function WalletProvider({
  children,
}: {
  children: ComponentChildren;
}) {
  const { chain } = useChain();
  // EIP-6963: the set of injected wallets that have announced themselves. We
  // connect through the SPECIFIC provider the user clicks, rather than the
  // contested `window.ethereum` global (which the last-loaded extension wins).
  const injectedProviders = useInjectedProviders();
  const [initializing, setInitializing] = useState(true);
  const [wallet, setWallet] = useState<WalletClient | null>(null);
  const [address, setAddress] = useState<Address | null>(null);
  // The raw EIP-1193 provider backing the connection. The viem wallet client is
  // derived from it (see the derive effect below) so account/chain switches and
  // auto-reconnect always re-bind to the SAME wallet the user selected.
  const [provider, setProvider] = useState<Eip1193Provider | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);
  // In-app notice shown when a connect attempt finds no injected wallet —
  // replaces a blocking window.alert so the message renders inside the app shell
  // (DaisyUI modal convention, same as the connect/dispute modals).
  const [noWalletNotice, setNoWalletNotice] = useState(false);

  // Auto-reconnect on page reload. Resolves the previously-selected wallet by
  // its EIP-6963 `rdns` (falling back to `window.ethereum` for wallets that
  // don't announce). Runs once, but re-attempts while the saved wallet hasn't
  // announced yet — announcements can land a tick after mount.
  const didAutoConnect = useRef(false);
  useEffect(() => {
    if (didAutoConnect.current) return;
    const savedAddress = localStorage.getItem("connectedAddress");
    const savedRdns = localStorage.getItem("connectedRdns");
    if (!savedAddress) {
      didAutoConnect.current = true;
      setInitializing(false);
      return;
    }
    const byRdns = savedRdns
      ? injectedProviders.find((d) => d.info.rdns === savedRdns)?.provider
      : undefined;
    // Saved wallet hasn't announced yet — wait for the next store snapshot.
    if (savedRdns && !byRdns && injectedProviders.length === 0) return;
    const resolved = byRdns ?? window.ethereum;
    didAutoConnect.current = true;
    if (!resolved) {
      setInitializing(false);
      return;
    }

    createWalletClient({ chain, transport: custom(resolved) })
      .getAddresses()
      .then(([addr]) => {
        if (addr && addr.toLowerCase() === savedAddress.toLowerCase()) {
          setAddress(addr);
          setProvider(resolved);
        } else {
          localStorage.removeItem("connectedAddress");
          localStorage.removeItem("connectedRdns");
        }
      })
      .catch(() => {
        localStorage.removeItem("connectedAddress");
        localStorage.removeItem("connectedRdns");
      })
      .finally(() => setInitializing(false));
  }, [chain, injectedProviders]);

  // Derive the viem wallet client from the selected provider + active chain.
  // Re-runs when the user switches wallet (provider) OR switches the dApp chain,
  // so the client transport always points at the right wallet on the right chain.
  useEffect(() => {
    if (!provider) {
      setWallet(null);
      return;
    }
    setWallet(createWalletClient({ chain, transport: custom(provider) }));
  }, [provider, chain]);

  // M13: react to wallet-side account switches. The user can change the
  // active account inside MetaMask without disconnecting from the dApp,
  // and the cached burner is keyed by `{wallet, chainId}` — if we keep
  // the old address state, every subsequent on-chain action would
  // either go through the wrong burner or be authorized by the wrong
  // wallet. Flush both caches and re-key on the SELECTED provider so the
  // publish gate goes back to "Derive burner" until the user re-signs.
  useEffect(() => {
    const p = provider;
    const on = p?.on;
    const removeListener = p?.removeListener;
    if (!p || !on || !removeListener) return;

    const handleAccountsChanged = (accounts: unknown) => {
      const list = Array.isArray(accounts) ? (accounts as string[]) : [];
      const raw = list[0] ?? null;
      // Canonicalize to EIP-55 so the stored address keeps one consistent
      // casing app-wide. Previously this stored `.toLowerCase()` while
      // `connect()`/auto-reconnect store viem's checksummed `getAddresses()`
      // value, leaving downstream SDKs (the relayer's bundled ethers rejects
      // mis-checksummed mixed case) to see inconsistent casing. viem's
      // `getAddress` repairs any valid-hex input to canonical EIP-55.
      let next: Address | null = null;
      if (raw) {
        try {
          next = getAddress(raw);
        } catch {
          next = null; // malformed → fall through to the disconnect branch
        }
      }
      if (!next) {
        // Wallet was disconnected at the provider level (or returned a
        // malformed address — treat the same).
        setProvider(null); // derive effect nulls the wallet client
        setAddress(null);
        localStorage.removeItem("connectedAddress");
        localStorage.removeItem("connectedRdns");
        clearBurnerCaches();
        return;
      }
      // Same account — nothing to do; provider sometimes re-emits. Both
      // sides are canonical EIP-55 now, so a direct compare is correct.
      if (address && next === address) return;

      // Different account: drop all derived material and re-key. The wallet
      // client transport is bound to the provider (not the account — viem
      // write paths pass `account` per-call), so only the address state and
      // the burner caches need to change. We deliberately clear ALL burner
      // entries (not just the previous `{wallet, chainId}` slot) because the
      // previous wallet may have other per-chain caches from earlier sessions.
      clearBurnerCaches();
      setAddress(next);
      localStorage.setItem("connectedAddress", next);
    };

    const handleChainChanged = () => {
      // The provider has switched chains under us. The chain-config
      // selector is the source of truth for the dApp's chain context;
      // burner caches are keyed by chainId so a real chain mismatch
      // surfaces via the existing `{wallet, chainId}` key change.
      // We still clear here as a belt-and-suspenders measure for the
      // case where the user accepts a wallet-side switch before the
      // chain selector catches up.
      clearBurnerCaches();
    };

    on.call(p, "accountsChanged", handleAccountsChanged);
    on.call(p, "chainChanged", handleChainChanged);

    return () => {
      removeListener.call(p, "accountsChanged", handleAccountsChanged);
      removeListener.call(p, "chainChanged", handleChainChanged);
    };
  }, [address, provider]);

  // Connect through a SPECIFIC wallet (the clicked EIP-6963 provider). Without a
  // detail we fall back to `window.ethereum` for legacy wallets that don't
  // announce via EIP-6963.
  const connect = async (detail?: EIP6963ProviderDetail) => {
    // A deliberate connect supersedes any still-pending auto-reconnect.
    didAutoConnect.current = true;
    const target = detail?.provider ?? window.ethereum;
    if (!target) {
      setNoWalletNotice(true);
      return;
    }

    setIsConnecting(true);
    try {
      await target.request({
        method: "eth_requestAccounts",
      });

      // Try to switch network to the selected one. If the chain isn't yet
      // known to the wallet (code 4902), proactively add it. We currently
      // only auto-add the local Hardhat network; mainnet/sepolia are well
      // known and don't need adding.
      try {
        await target.request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId: `0x${chain.id.toString(16)}` }],
        });
      } catch (switchError: any) {
        const code = switchError?.code ?? switchError?.data?.originalError?.code;
        if (code === 4902 && chain.id === localhost.id) {
          try {
            await target.request({
              method: "wallet_addEthereumChain",
              params: [HARDHAT_ADD_ETHEREUM_CHAIN_PARAMS],
            });
            await target.request({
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

      const [userAddress] = await createWalletClient({
        chain,
        transport: custom(target),
      }).getAddresses();

      setAddress(userAddress);
      setProvider(target); // derive effect builds the wallet client
      localStorage.setItem("connectedAddress", userAddress);
      // Persist which wallet so auto-reconnect re-binds to it (not whatever
      // currently owns `window.ethereum`).
      if (detail) {
        localStorage.setItem("connectedRdns", detail.info.rdns);
      } else {
        localStorage.removeItem("connectedRdns");
      }
    } catch (err: any) {
      if (err.code !== 4001)
        console.error("Connection rejected:", err); // 4001 = user cancelled
    } finally {
      setIsConnecting(false);
    }
  };

  const disconnect = () => {
    setProvider(null); // derive effect nulls the wallet client
    setAddress(null);
    localStorage.removeItem("connectedAddress");
    localStorage.removeItem("connectedRdns");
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

  // Prevent unnecessary re-renders. `chain` is in the deps because `connect`
  // closes over it (chain switch/add + client build).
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
    [address, wallet, isConnecting, initializing, chain]
  );

  return (
    <WalletContext.Provider value={value}>
      {children}
      {noWalletNotice && (
        <div class="modal modal-open" role="dialog">
          <div class="modal-box">
            <h3 class="font-bold text-lg m-0 mb-2">No wallet found</h3>
            <p class="text-sm text-base-content/70 m-0">
              No injected wallet detected. Please install MetaMask, Brave Wallet, or Rabby, then try
              connecting again.
            </p>
            <div class="modal-action">
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => setNoWalletNotice(false)}
              >
                Got it
              </button>
            </div>
          </div>
          <div class="modal-backdrop" onClick={() => setNoWalletNotice(false)} />
        </div>
      )}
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
