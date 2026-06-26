// Bounded, self-refreshing pull-payment balance hook.
//
// Extracted from `funding-split.tsx` so both the Balances panel's
// `ClaimableBalance` row and the resolved-dispute `ClaimSettlement` CTA share one
// implementation of the `pendingWithdrawals[wallet]` read (no duplication).

import { useEffect, useState } from "preact/hooks";
import type { Address, PublicClient } from "viem";

import { useViem } from "../providers/viem-provider";
import { readPendingBalance } from "@/lib/wallet/withdraw";

/** Bounded, self-refreshing pull-payment balance for `wallet` — the M23.6 read
 *  analog of `useEthBalance`: one `getPendingBalance(wallet)` point-read on mount
 *  + on each new block (the 3s cache dedupes), never a `getLogs`/log scan.
 *  `refetch` forces an immediate FRESH (uncached) read — called post-withdraw so
 *  the row drops to 0 on receipt without waiting for the next block or a manual
 *  reload. `null` until the first read resolves (or while `wallet` is absent). */
export function usePendingBalance(wallet: Address | null | undefined): {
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
