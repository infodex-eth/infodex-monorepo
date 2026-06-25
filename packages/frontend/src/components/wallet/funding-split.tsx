// Unified EOA + burner balance + funding-split surface (M22.7.3 D2/D3/D4).
//
// Surfaces *where the user's funds sit* and *what each identity has to fund*:
//   - the Wallet (EOA) holds the user's funds and pays every wallet-direct
//     write — buying copies, dispute fees, appeals — and tops up the burner;
//   - the burner is a derived signer that routes publishing writes through its
//     `BurnerProxy`, so it needs its own ETH for gas on create-listing, juror
//     votes, and stake top-ups.
//
// Both balances are bounded `getBalance` point-reads (no `getLogs`/log scan).
// The burner row only renders where a burner actually exists — gated on
// `useBurner()`'s `isSupportedChain` (Sepolia) + `isCached`. USD is optional and
// sourced from the on-chain contract price (`useWeiPerCent`), never the
// Chainlink header feed.
//
// Self-contained (owns its reads) so it drops into both the connect-wallet
// modal and the home panel.

import { useEffect, useState } from "preact/hooks";
import type { Address, Hex, PublicClient } from "viem";

import { useChain } from "../providers/chain-provider";
import { useViem } from "../providers/viem-provider";
import { useWallet } from "../providers/viem-wallet-provider";
import { useBurner } from "@/lib/burner";
import { featuresFor } from "@/lib/chain-config";
import { fmtUsdFromWei, useWeiPerCent } from "@/lib/eth-price";
import { errMessage, fmtEth } from "@/lib/fmt";
import type { PurchaseWriteDeps } from "@/lib/purchase/buy";
import { hasClaimable, readPendingBalance, withdrawFromEscrow } from "@/lib/wallet/withdraw";
import { withdrawBurnerToWallet } from "@/lib/wallet/withdraw-burner";
import { BusyButton } from "@/components/ui";

/** Bounded, self-refreshing ETH balance for `address` (M22.7.3 D2). One
 *  `getBalance` point-read on mount + on each new block (the 3s cache dedupes
 *  rapid reads) — never a `getLogs`/log scan. `null` until the first read
 *  resolves, or while `address` is absent (no burner derived / disconnected). */
function useEthBalance(address: Address | null | undefined): bigint | null {
  const client = useViem();
  const [balance, setBalance] = useState<bigint | null>(null);

  useEffect(() => {
    if (!address) {
      setBalance(null);
      return;
    }
    let cancelled = false;
    const read = () => {
      client
        .withCache({ ttlSeconds: 3 })
        .getBalance({ address })
        .then((b) => {
          if (!cancelled) setBalance(b);
        })
        .catch(console.error);
    };
    read();
    const unwatch = client.watchBlockNumber({ onBlockNumber: read, pollingInterval: 5_000 });
    return () => {
      cancelled = true;
      unwatch();
    };
  }, [address, client]);

  return balance;
}

/** Bounded, self-refreshing pull-payment balance for `wallet` — the M23.6 read
 *  analog of `useEthBalance`: one `getPendingBalance(wallet)` point-read on mount
 *  + on each new block (the 3s cache dedupes), never a `getLogs`/log scan.
 *  `refetch` forces an immediate FRESH (uncached) read — called post-withdraw so
 *  the row drops to 0 on receipt without waiting for the next block or a manual
 *  reload. `null` until the first read resolves (or while `wallet` is absent). */
function usePendingBalance(wallet: Address | null | undefined): {
  balance: bigint | null;
  refetch: () => void;
} {
  const client = useViem();
  const [balance, setBalance] = useState<bigint | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!wallet) {
      setBalance(null);
      return;
    }
    let cancelled = false;
    const read = (fresh: boolean) => {
      const c = (fresh ? client : client.withCache({ ttlSeconds: 3 })) as unknown as PublicClient;
      readPendingBalance(c, wallet)
        .then((b) => {
          if (!cancelled) setBalance(b);
        })
        .catch(console.error);
    };
    // A `nonce` bump (refetch) reads fresh — a just-mined withdraw must not be
    // served the stale non-zero value from the 3s block cache. Mount and
    // chain-switch reads (nonce 0) go through the cache like the block ticks do.
    read(nonce > 0);
    const unwatch = client.watchBlockNumber({
      onBlockNumber: () => read(false),
      pollingInterval: 5_000,
    });
    return () => {
      cancelled = true;
      unwatch();
    };
  }, [wallet, client, nonce]);

  return { balance, refetch: () => setNonce((n) => n + 1) };
}

export function FundingSplit() {
  const { address } = useWallet();
  const { chain } = useChain();
  const { burner, isCached, isSupportedChain } = useBurner();
  const { weiPerCent } = useWeiPerCent();

  const eoaWei = useEthBalance(address);
  const hasBurner = isSupportedChain && isCached && !!burner;
  const burnerWei = useEthBalance(burner && isSupportedChain && isCached ? burner.address : null);

  // Nothing to show until a wallet is connected.
  if (!address) return null;

  return (
    <div className="rounded-lg border border-light bg-base-100 p-4 space-y-3 text-left">
      <small className="text-base-content/60 uppercase tracking-wide block">
        Balances &amp; funding
      </small>

      {/* Wallet (EOA) — always present once connected. */}
      <BalanceRow
        label="Wallet (EOA)"
        wei={eoaWei}
        usd={fmtUsdFromWei(eoaWei ?? 0n, weiPerCent)}
        role="Holds your funds. Pays wallet-direct writes — buying copies, dispute fees, appeals — and tops up the burner."
      />

      {/* Burner — only where one actually exists (Sepolia + derived). */}
      {hasBurner ? (
        <div className="flex flex-col gap-1">
          <BalanceRow
            label="Burner"
            wei={burnerWei}
            usd={fmtUsdFromWei(burnerWei ?? 0n, weiPerCent)}
            role="Routes your publishing writes through its BurnerProxy. Needs ETH for gas on create-listing, juror votes, and stake top-ups."
          />
          <BurnerWithdraw burnerWei={burnerWei} />
        </div>
      ) : isSupportedChain ? (
        <p className="text-sm text-base-content/60">
          No burner derived yet. Deriving one creates a separate signer that needs its own ETH to
          publish listings, vote as a juror, and top up stake — funded from your wallet.
        </p>
      ) : (
        <p className="text-sm text-base-content/60">
          Burner identities are only used where browser-side FHE writes are enabled (Sepolia). On
          this chain your wallet covers everything.
        </p>
      )}

      {/* Claimable balance — the pull-payment exit. Gated on the per-chain
          `fheWritesEnabled` SSOT (Sepolia), where settlements actually occur. */}
      {featuresFor(chain.id).fheWritesEnabled && <ClaimableBalance weiPerCent={weiPerCent} />}
    </div>
  );
}

/** Claimable-balance row + Withdraw action (M23.6). Surfaces the existing
 *  `pendingWithdrawals[wallet]` pull-payment — proceeds, refunds, and dispute
 *  settlements all collect here, and `withdrawFromEscrow` is the only exit.
 *  Self-contained: assembles `PurchaseWriteDeps` exactly as `use-dispute-flow`'s
 *  `getWriteDeps` does (`useWallet` → wallet/address, `useChain` → chain,
 *  `useViem` → publicClient) so the withdraw is WALLET-DIRECT (`msg.sender =
 *  wallet`) — no burner/proxy in the path. */
function ClaimableBalance({ weiPerCent }: { weiPerCent: bigint | null }) {
  const client = useViem();
  const { wallet, address } = useWallet();
  const { chain } = useChain();

  const { balance, refetch } = usePendingBalance(address);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onWithdraw = async () => {
    if (!wallet || !address) return;
    setError(null);
    setBusy(true);
    try {
      const deps: PurchaseWriteDeps = {
        walletClient: wallet,
        walletAddr: address,
        walletChain: chain,
        publicClient: client as unknown as PublicClient,
        chainId: chain.id,
      };
      await withdrawFromEscrow(deps);
      // Re-read on receipt so the row drops to 0 with no manual reload.
      refetch();
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const usd = fmtUsdFromWei(balance ?? 0n, weiPerCent);

  return (
    <div className="flex flex-col gap-1 border-t border-light pt-3">
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-medium">Claimable balance</span>
        <span className="font-mono text-sm whitespace-nowrap">
          {balance === null ? "…" : fmtEth(balance)}
          {balance !== null && usd && <span className="text-base-content/50"> · {usd}</span>}
        </span>
      </div>

      {balance === null ? null : hasClaimable(balance) ? (
        <>
          <small className="text-base-content/60">
            Proceeds, refunds, and dispute settlements collect here. Withdraw sweeps the full
            balance to your wallet.
          </small>
          <BusyButton class="btn-primary btn-sm self-start" busy={busy} onClick={onWithdraw}>
            Withdraw
          </BusyButton>
          {error && <small className="text-error">{error}</small>}
        </>
      ) : (
        <small className="text-base-content/60">Nothing to withdraw.</small>
      )}
    </div>
  );
}

/** Burner → wallet sweep action (M25.2 D1). Surfaces under the burner balance
 *  row so leftover gas-funding ETH isn't stranded. Self-contained like
 *  `ClaimableBalance`: assembles its deps from `useBurner` (signer) + `useViem`
 *  (publicClient) + `useChain` (chainId) + `useWallet` (destination). The burner
 *  signs its own outbound transfer — no proxy/wallet popup. Only rendered inside
 *  the `hasBurner` branch, so `burner` is present. Balances refresh on the next
 *  block via `useEthBalance`'s watcher, so no explicit refetch is wired. */
function BurnerWithdraw({ burnerWei }: { burnerWei: bigint | null }) {
  const client = useViem();
  const { address } = useWallet();
  const { chain } = useChain();
  const { burner } = useBurner();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sweptHash, setSweptHash] = useState<Hex | null>(null);

  // Nothing to sweep until there's a positive balance. A sub-gas-reserve dust
  // balance still shows the button — the lib rejects it with a clear message.
  if (burnerWei === null || burnerWei <= 0n) return null;

  const explorerUrl = chain.blockExplorers?.default?.url;

  const onWithdraw = async () => {
    // Never fail silently: the button only renders inside `hasBurner`, so this
    // guard shouldn't trip — but if it does, say so rather than no-op.
    if (!burner || !address) {
      setError("Burner or wallet unavailable — reconnect and re-derive the burner.");
      return;
    }
    setError(null);
    setSweptHash(null);
    setBusy(true);
    try {
      const hash = await withdrawBurnerToWallet({
        burner,
        publicClient: client as unknown as PublicClient,
        chainId: chain.id,
        walletAddr: address,
      });
      setSweptHash(hash);
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <BusyButton class="btn-secondary btn-sm self-start" busy={busy} onClick={onWithdraw}>
        Withdraw to wallet
      </BusyButton>
      {error && <small className="text-error">{error}</small>}
      {sweptHash &&
        (explorerUrl ? (
          <small className="text-success">
            Swept to wallet ·{" "}
            <a href={`${explorerUrl}/tx/${sweptHash}`} target="_blank" rel="noreferrer" class="link">
              view tx
            </a>
          </small>
        ) : (
          <small className="text-success">Swept to wallet ✓</small>
        ))}
    </>
  );
}

function BalanceRow({
  label,
  wei,
  usd,
  role,
}: {
  label: string;
  wei: bigint | null;
  /** Optional USD equivalent (contract price); omitted when the price is
   *  unknown — ETH is the required figure. */
  usd: string | null;
  role: string;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-medium">{label}</span>
        <span className="font-mono text-sm whitespace-nowrap">
          {wei === null ? "…" : fmtEth(wei)}
          {wei !== null && usd && <span className="text-base-content/50"> · {usd}</span>}
        </span>
      </div>
      <small className="text-base-content/60">{role}</small>
    </div>
  );
}
