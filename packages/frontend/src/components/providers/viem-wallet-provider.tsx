import { createContext, type ComponentChildren } from "preact";
import {
  useCallback,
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
  /** The raw EIP-1193 provider backing the connection (null when
   *  disconnected). Exposed so the read path (`viem-provider.tsx`) can route
   *  reads through the wallet's own RPC — independent quota, trustworthy
   *  state (the public free-tier endpoints intermittently serve empty state;
   *  see `src/lib/rpc-health.ts`). */
  provider: Eip1193Provider | null;
  /** The chain the wallet is ACTUALLY on (from `eth_chainId` +
   *  `chainChanged`), which can differ from the app's selected chain — users
   *  switch chains inside the wallet after connecting. Consumers must only
   *  read through `provider` when this matches the app chain, else
   *  wrong-chain data comes back looking legitimate. Null when disconnected
   *  or not yet resolved. */
  walletChainId: number | null;
  isConnected: boolean;
  isConnecting: boolean;
  connect: (detail?: EIP6963ProviderDetail) => Promise<void>;
  /** Re-prompt the wallet's account picker (`wallet_requestPermissions`) so the
   *  user can switch which account the dApp uses, without disconnecting. */
  switchAccount: () => Promise<void>;
  disconnect: () => void;
} | null>(null);

/** `eth_chainId` / `chainChanged` deliver the chain as a hex string. */
function parseChainIdHex(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Number.parseInt(value, 16);
  return Number.isNaN(parsed) ? null : parsed;
}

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
  // The wallet's ACTUAL chain — resolved from `eth_chainId` when a provider is
  // set and kept fresh by the `chainChanged` listener below. Distinct from the
  // dApp's selected chain (chain-provider): the read path only routes through
  // the wallet while the two agree.
  const [walletChainId, setWalletChainId] = useState<number | null>(null);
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

  // Resolve the wallet's actual chain whenever a provider is (re)set — connect
  // and auto-reconnect both land here. `chainChanged` keeps it fresh afterwards
  // (its handler uses the event's own chainId argument, no re-request).
  useEffect(() => {
    if (!provider) {
      setWalletChainId(null);
      return;
    }
    let cancelled = false;
    Promise.resolve(provider.request({ method: "eth_chainId" }))
      .then((hex) => {
        if (!cancelled) setWalletChainId(parseChainIdHex(hex));
      })
      .catch(() => {
        if (!cancelled) setWalletChainId(null); // unknown chain → wallet reads stay off
      });
    return () => {
      cancelled = true;
    };
  }, [provider]);

  // Keep a ref to the live address so the provider-event listeners can read the
  // current value WITHOUT re-subscribing on every account change. The old effect
  // had `[address, provider]` deps, so it tore the listener down + re-attached it
  // on each switch and the same-account guard read a closure-captured `address`.
  // A coalesced/duplicate `accountsChanged` carrying the OLD account, or a second
  // switch landing during the detach/re-attach window, could then short-circuit
  // the update and strand the dApp on the previous account.
  const addressRef = useRef(address);
  useEffect(() => {
    addressRef.current = address;
  }, [address]);

  // Same pattern for the provider, so `switchAccount` / `disconnect` can reach
  // the live provider without closing over a stale `provider` (and without
  // bloating the context `useMemo` deps).
  const providerRef = useRef(provider);
  useEffect(() => {
    providerRef.current = provider;
  }, [provider]);

  // M13: apply a wallet-reported active account. The user can change the active
  // account inside MetaMask without disconnecting from the dApp, and the cached
  // burner is keyed by `{wallet, chainId}` — keeping the old address would route
  // every subsequent on-chain action through the wrong burner / wrong wallet.
  // So we flush ALL burner caches and re-key on the SELECTED provider (the
  // publish gate falls back to "Derive burner" until the user re-signs).
  //
  // Stable (`useCallback`, no deps): it reads `addressRef.current`, not a closed-
  // over `address`, and is shared by the `accountsChanged` listener and the
  // focus/visibility reconcile below. Takes the first entry of `eth_accounts` /
  // `accountsChanged` (or null/empty for a wallet-level disconnect or lock).
  const applyAccount = useCallback((rawAccount: string | null | undefined) => {
    // Canonicalize to EIP-55 so the stored address keeps one consistent casing
    // app-wide — `connect()`/auto-reconnect store viem's checksummed
    // `getAddresses()` value, and downstream SDKs (the relayer's bundled ethers)
    // reject mis-checksummed mixed case. viem's `getAddress` repairs any
    // valid-hex input to canonical EIP-55.
    let next: Address | null = null;
    if (rawAccount) {
      try {
        next = getAddress(rawAccount);
      } catch {
        next = null; // malformed → fall through to the disconnect branch
      }
    }
    if (!next) {
      // Wallet disconnected/locked at the provider level (or returned a
      // malformed address — treat the same).
      setProvider(null); // derive effect nulls the wallet client
      setAddress(null);
      localStorage.removeItem("connectedAddress");
      localStorage.removeItem("connectedRdns");
      clearBurnerCaches();
      return;
    }
    // Same account — nothing to do; providers re-emit and the reconcile fires on
    // every focus. Both sides are canonical EIP-55, so a direct compare works.
    if (addressRef.current && next === addressRef.current) return;

    // Different account: drop all derived material and re-key. The wallet client
    // transport is bound to the provider (not the account — viem write paths
    // pass `account` per-call), so only the address state and the burner caches
    // need to change. We deliberately clear ALL burner entries (not just the
    // previous `{wallet, chainId}` slot) because the previous wallet may have
    // other per-chain caches from earlier sessions.
    clearBurnerCaches();
    setAddress(next);
    localStorage.setItem("connectedAddress", next);
  }, []);

  // Subscribe to provider events. Deps are `[provider, applyAccount]` and
  // `applyAccount` is stable, so the listener attaches ONCE per provider — no
  // churn, no stale closure (contrast the old `[address, provider]`).
  useEffect(() => {
    const p = provider;
    const on = p?.on;
    const removeListener = p?.removeListener;
    if (!p || !on || !removeListener) return;

    const handleAccountsChanged = (accounts: unknown) => {
      const list = Array.isArray(accounts) ? (accounts as string[]) : [];
      applyAccount(list[0] ?? null);
    };

    const handleChainChanged = (nextChainId: unknown) => {
      // The provider has switched chains under us. Track the new chain (the
      // event delivers it as a hex string — no need to re-request) so the read
      // path can drop/resume the wallet transport immediately. The chain-config
      // selector remains the source of truth for the dApp's chain context;
      // burner caches are keyed by chainId so a real chain mismatch surfaces
      // via the existing `{wallet, chainId}` key change. We still clear here as
      // a belt-and-suspenders measure for the case where the user accepts a
      // wallet-side switch before the chain selector catches up.
      setWalletChainId(parseChainIdHex(nextChainId));
      clearBurnerCaches();
    };

    on.call(p, "accountsChanged", handleAccountsChanged);
    on.call(p, "chainChanged", handleChainChanged);

    return () => {
      removeListener.call(p, "accountsChanged", handleAccountsChanged);
      removeListener.call(p, "chainChanged", handleChainChanged);
    };
  }, [provider, applyAccount]);

  // Deterministic reconcile (safety net for the listener above). Some wallets
  // coalesce or never fire `accountsChanged` for a switch made while the dApp tab
  // is backgrounded — and opening the extension popup blurs the page, so re-
  // reading `eth_accounts` on focus/visibility catches any missed emit regardless
  // of the wallet's exact behaviour. `applyAccount` no-ops when nothing changed.
  useEffect(() => {
    const p = provider;
    if (!p) return;

    const reconcile = () => {
      if (document.visibilityState === "hidden") return;
      Promise.resolve(p.request({ method: "eth_accounts" }))
        .then((accounts) => {
          const list = Array.isArray(accounts) ? (accounts as string[]) : [];
          applyAccount(list[0] ?? null);
        })
        .catch(() => undefined); // a transient provider error just retries next focus
    };

    window.addEventListener("focus", reconcile);
    document.addEventListener("visibilitychange", reconcile);
    return () => {
      window.removeEventListener("focus", reconcile);
      document.removeEventListener("visibilitychange", reconcile);
    };
  }, [provider, applyAccount]);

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
      // Re-request the `eth_accounts` permission so the wallet shows its account
      // picker on EVERY explicit connect. A bare `eth_requestAccounts` silently
      // reuses the originally-granted permission and returns the first-permitted
      // account regardless of the user's current MetaMask selection — so the
      // dApp would stay pinned to the first account (and disconnect→reconnect
      // couldn't switch it). Fall back to `eth_requestAccounts` for wallets that
      // don't implement `wallet_requestPermissions`.
      try {
        await target.request({
          method: "wallet_requestPermissions",
          params: [{ eth_accounts: {} }],
        });
      } catch (permErr: any) {
        if (permErr?.code === 4001) throw permErr; // user rejected → abort connect
        await target.request({ method: "eth_requestAccounts" });
      }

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
    // Best-effort: tell the wallet to forget the dApp's account permission so a
    // later reconnect re-prompts the account picker (instead of silently reusing
    // the old grant) and the dApp drops out of the wallet's connected-sites list.
    // MetaMask-only + recently added — ignore failures; `connect()`'s
    // `wallet_requestPermissions` already covers wallets without revoke.
    providerRef.current
      ?.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] })
      .catch(() => undefined);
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

  // Switch which account the dApp uses WITHOUT disconnecting. Re-prompts the
  // wallet's account picker (`wallet_requestPermissions`), then re-reads the now-
  // selected account and re-keys through `applyAccount` (canonicalize →
  // same-account guard → clear burner caches → setAddress → persist). The wallet
  // client transport is bound to the provider, not the account (viem write paths
  // pass `account` per-call), so the provider stays put — only the address +
  // burner change. No-ops if the user picks the same account or cancels.
  const switchAccount = async () => {
    const p = providerRef.current;
    if (!p) return;
    try {
      await p.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] });
      const [addr] = await createWalletClient({ chain, transport: custom(p) }).getAddresses();
      applyAccount(addr ?? null);
    } catch (err: any) {
      if (err?.code !== 4001) console.error("Switch account failed:", err); // 4001 = cancelled
    }
  };

  // Prevent unnecessary re-renders. `chain` is in the deps because `connect` /
  // `switchAccount` close over it (chain switch/add + client build).
  const value = useMemo(
    () => ({
      initializing,
      address,
      wallet,
      provider,
      walletChainId,
      isConnected: !!address,
      isConnecting,
      connect,
      switchAccount,
      disconnect,
    }),
    [address, wallet, provider, walletChainId, isConnecting, initializing, chain]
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
