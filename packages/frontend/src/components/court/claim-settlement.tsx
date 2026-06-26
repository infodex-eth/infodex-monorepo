// Claim-settlement CTA for a resolved dispute — the pull-payment exit, surfaced
// at the point of victory.
//
// Dispute settlement is pull-based: the terminator only credits
// `pendingWithdrawals[wallet]`; nothing transfers until the winner calls
// `withdrawFromEscrow()` (WALLET-DIRECT — the burner is never the recipient).
// The resolved-dispute banner (`disputeOutcomeLabel`) states the outcome but
// offered no way to claim, so the winner had to hunt for the Balances panel
// (`FundingSplit`). This compact CTA wires the same wallet-direct withdraw right
// under that banner. It reuses the shipped `withdraw.ts` lib + the shared
// `usePendingBalance` hook (same path `ClaimableBalance` uses).
//
// Self-gating: renders nothing unless on a settlement-capable chain (Sepolia,
// `featuresFor().fheWritesEnabled`) AND the connected wallet has a positive
// claimable balance — so it never shows for a live dispute, a zero-balance loser,
// or a wallet that already withdrew (the balance read drops to 0 post-withdraw).

import { useState } from "preact/hooks";
import type { PublicClient } from "viem";

import { useChain } from "@/components/providers/chain-provider";
import { useViem } from "@/components/providers/viem-provider";
import { useWallet } from "@/components/providers/viem-wallet-provider";
import { usePendingBalance } from "@/components/wallet/use-pending-balance";
import { BusyButton } from "@/components/ui";
import { featuresFor } from "@/lib/chain-config";
import { fmtUsdFromWei, useWeiPerCent } from "@/lib/eth-price";
import { errMessage, fmtEth } from "@/lib/fmt";
import type { PurchaseWriteDeps } from "@/lib/purchase/buy";
import { hasClaimable, withdrawFromEscrow } from "@/lib/wallet/withdraw";

export function ClaimSettlement() {
  const client = useViem();
  const { wallet, address } = useWallet();
  const { chain } = useChain();
  const { weiPerCent } = useWeiPerCent();
  const { balance, refetch } = usePendingBalance(address);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  // Settlements + the withdraw only work where FHE writes are enabled (Sepolia).
  if (!featuresFor(chain.id).fheWritesEnabled) return null;
  // Nothing to claim (null = not yet read, 0 = empty / already withdrawn) and no
  // success to confirm → render nothing, so a live dispute or zero-balance loser
  // sees no CTA. `done` keeps the success line up after the balance drops to 0.
  if (!address || (!hasClaimable(balance) && !done)) return null;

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
      setDone(true);
      refetch(); // fresh read → balance drops to 0 on receipt
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const usd = fmtUsdFromWei(balance ?? 0n, weiPerCent);

  return (
    <div class="flex flex-col gap-1 rounded-lg border border-light bg-base-100 p-3 text-sm">
      {hasClaimable(balance) ? (
        <>
          <span>
            You have{" "}
            <span class="font-bold">
              {fmtEth(balance ?? 0n)}
              {usd && <span> · {usd}</span>}
            </span>{" "}
            in claimable funds.
          </span>
          <small class="text-base-content/60">
            Proceeds, refunds, and dispute settlements collect here. Withdraw sweeps the full
            balance to your wallet.
          </small>
          <BusyButton class="btn-primary btn-sm self-start" busy={busy} onClick={onWithdraw}>
            Withdraw to wallet
          </BusyButton>
          {error && <small class="text-error">{error}</small>}
        </>
      ) : (
        <span class="text-success">Withdrawn ✓ — sent to your wallet.</span>
      )}
    </div>
  );
}
