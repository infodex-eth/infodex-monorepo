// Wallet-only payout surface (M23.6) — the frontend's first caller of the
// pull-payment exit.
//
// Every settlement credits `pendingWithdrawals[wallet]` (happy-path proceeds,
// dispute wins, 50/50 splits, refunds), keyed by the wallet (`msg.sender` sealed
// at settle time). The sole exit is `withdrawFromEscrow()`, which sweeps the
// caller's FULL pending balance to `msg.sender`. Until now nothing called it, so
// a seller's proceeds were stranded with no button to claim.
//
// WALLET-DIRECT, never proxy/burner-routed: the credit is keyed to the wallet,
// so the withdraw `msg.sender` must equal that wallet (Wallet-only payout
// invariant). The read is a single bounded `getPendingBalance(wallet)`
// point-read — M21 bounded-reads invariant, never `getLogs`. The write mirrors
// `purchase/escrow.ts` `approveDelivery` (writeContract → waitForTransactionReceipt).
//
// Impure + Sepolia-only (like `buyListing` / `approveDelivery`) — manual-e2e, not
// vitest. Only the pure `hasClaimable` predicate is unit-tested.

import type { Address, Hex, PublicClient } from "viem";

import { FHEListingsGate } from "@/contracts";

import type { PurchaseWriteDeps } from "@/lib/purchase/buy";

/** Bounded point-read of the caller's pull-payment balance —
 *  `getPendingBalance(wallet)`, a single `readContract` (M21: never a
 *  `getLogs`/log scan). */
export async function readPendingBalance(
  publicClient: PublicClient,
  wallet: Address
): Promise<bigint> {
  return publicClient.readContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "getPendingBalance",
    args: [wallet],
  });
}

/** Whether there is anything to withdraw — gates the Withdraw action vs the
 *  zero-state. `null` (not yet read) is treated as not-claimable. */
export function hasClaimable(wei: bigint | null): boolean {
  return wei !== null && wei > 0n;
}

/** Drain the caller's pending balance. WALLET-DIRECT — `msg.sender = wallet`,
 *  never proxy/burner-routed: the credit is keyed to the wallet, so the withdraw
 *  must come from it. `withdrawFromEscrow()` takes no args and sweeps the full
 *  balance. Mirrors `approveDelivery` (writeContract → wait receipt). */
export async function withdrawFromEscrow(deps: PurchaseWriteDeps): Promise<{ txHash: Hex }> {
  const txHash = await deps.walletClient.writeContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "withdrawFromEscrow",
    args: [],
    account: deps.walletAddr,
    chain: deps.walletChain,
  });
  await deps.publicClient.waitForTransactionReceipt({ hash: txHash });
  return { txHash };
}
