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
import type { Address } from "viem";

import { useViem } from "../providers/viem-provider";
import { useWallet } from "../providers/viem-wallet-provider";
import { useBurner } from "@/lib/burner";
import { fmtUsdFromWei, useWeiPerCent } from "@/lib/eth-price";
import { fmtEth } from "@/lib/format-eth";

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

export function FundingSplit() {
  const { address } = useWallet();
  const { burner, isCached, isSupportedChain } = useBurner();
  const { weiPerCent } = useWeiPerCent();

  const eoaWei = useEthBalance(address);
  const hasBurner = isSupportedChain && isCached && !!burner;
  const burnerWei = useEthBalance(burner && isSupportedChain && isCached ? burner.address : null);

  // Nothing to show until a wallet is connected.
  if (!address) return null;

  return (
    <div className="rounded-lg border border-base-300 bg-base-100 p-4 space-y-3 text-left">
      <small className="text-base-content/60 uppercase tracking-wide block">Balances &amp; funding</small>

      {/* Wallet (EOA) — always present once connected. */}
      <BalanceRow
        label="Wallet (EOA)"
        wei={eoaWei}
        usd={fmtUsdFromWei(eoaWei ?? 0n, weiPerCent)}
        role="Holds your funds. Pays wallet-direct writes — buying copies, dispute fees, appeals — and tops up the burner."
      />

      {/* Burner — only where one actually exists (Sepolia + derived). */}
      {hasBurner ? (
        <BalanceRow
          label="Burner"
          wei={burnerWei}
          usd={fmtUsdFromWei(burnerWei ?? 0n, weiPerCent)}
          role="Routes your publishing writes through its BurnerProxy. Needs ETH for gas on create-listing, juror votes, and stake top-ups."
        />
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
    </div>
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
