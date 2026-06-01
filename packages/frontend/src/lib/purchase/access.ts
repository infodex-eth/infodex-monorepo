// Buyer-side access: finality gating + `allowBuyerToAccess`.
//
// B1. The pure finality helpers mirror the contract's STRICT
// `block.number > boughtAtBlock + delta` guard and are unit-tested. The impure
// write (`allowBuyerToAccess`) runs only against Sepolia and is covered by the
// manual flow / M16, not vitest. The receive step itself reuses
// `recoverPrivateFile` (`src/lib/publish`) verbatim — see `use-purchase-flow.ts`.

import type { Hex } from "viem";

import { FHEListingsGate } from "@/contracts";
import type { RecoverPrivatePhase } from "@/lib/publish";

import type { PurchaseWriteDeps } from "./buy";

/** `Listing.releaseStrategy`: 0 SoftFinality | 1 SafeFinality | 2 HardFinality. */
export type ReleaseStrategy = number;

/** Blocks the contract requires AFTER the purchase block before
 *  `allowBuyerToAccess` succeeds. Soft grants the ACL inside `buyListing` (0). */
export function finalityDelta(strategy: ReleaseStrategy): number {
  switch (strategy) {
    case 1:
      return 4; // SafeFinality
    case 2:
      return 64; // HardFinality
    default:
      return 0; // SoftFinality (immediate) + any unknown strategy
  }
}

/** SoftFinality grants the ACL inside `buyListing`, so `allowBuyerToAccess` must
 *  NOT be called for it (it reverts `AlreadyReleased`). */
export function isImmediateAccess(strategy: ReleaseStrategy): boolean {
  return finalityDelta(strategy) === 0;
}

/** STRICT mirror of the on-chain guard `block.number > boughtAtBlock + delta`.
 *  Immediate (Soft) access is always satisfied. */
export function canRequestAccess(
  currentBlock: bigint,
  purchaseBlock: bigint,
  strategy: ReleaseStrategy
): boolean {
  if (isImmediateAccess(strategy)) return true;
  return currentBlock > purchaseBlock + BigInt(finalityDelta(strategy));
}

/** Blocks remaining until `canRequestAccess` flips true (0 once satisfied).
 *  Because the contract uses strict `>`, the first eligible block is
 *  `purchaseBlock + delta + 1`. */
export function blocksUntilAccess(
  currentBlock: bigint,
  purchaseBlock: bigint,
  strategy: ReleaseStrategy
): bigint {
  if (canRequestAccess(currentBlock, purchaseBlock, strategy)) return 0n;
  const target = purchaseBlock + BigInt(finalityDelta(strategy)) + 1n;
  return target > currentBlock ? target - currentBlock : 0n;
}

/** Map `recoverPrivateFile`'s phase to buyer-facing copy. */
export function receivePhaseLabel(phase: RecoverPrivatePhase | null): string {
  switch (phase) {
    case "awaiting-signature":
      return "Approve decryption in your wallet…";
    case "fetching":
      return "Downloading the encrypted file…";
    case "decrypting":
      return "Decrypting…";
    default:
      return "Receiving…";
  }
}

export interface AllowAccessArgs {
  readonly listingIdx: bigint;
}

/** Second wallet prompt — Safe/Hard ONLY. Reverts `AlreadyReleased` if the ACL
 *  is already granted (treat as a success-advance upstream), `FinalityNotSatisfied`
 *  if the block-wait hasn't elapsed. */
export async function allowBuyerToAccess(
  args: AllowAccessArgs,
  deps: PurchaseWriteDeps
): Promise<{ txHash: Hex }> {
  const txHash = await deps.walletClient.writeContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "allowBuyerToAccess",
    args: [args.listingIdx],
    account: deps.walletAddr,
    chain: deps.walletChain,
  });
  await deps.publicClient.waitForTransactionReceipt({ hash: txHash });
  return { txHash };
}
