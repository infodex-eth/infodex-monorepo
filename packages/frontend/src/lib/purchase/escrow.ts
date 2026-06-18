// Buyer-side escrow: `getEscrow` reads, status / rating helpers,
// `approveDelivery`, and the single-listing purchase restore.
//
// B1. Pure status / rating helpers are unit-tested. The impure parts
// (`approveDelivery` write, `getEscrow` / `CopyPurchased` reads) run against a
// live chain and are covered by the manual Sepolia flow / M16.

import { parseAbiItem } from "viem";
import type { Address, Hex, ReadContractReturnType } from "viem";

import { FHEListingsGate } from "@/contracts";

import type { PurchaseWriteDeps } from "./buy";
import { getLogsChunked, isMissingGetter } from "./log-scan";

export type EscrowData = ReadContractReturnType<typeof FHEListingsGate.abi, "getEscrow">;

/** `EscrowLib.Status` — verified order against `EscrowLib.sol`. */
export const ESCROW_STATUS = {
  AwaitingBuyerDecision: 0,
  Reviewed: 1,
  ChallengePeriodEnded: 2,
  InDispute: 3,
  AwaitingRetrial: 4,
  DisputeEndedBuyerWon: 5,
  DisputeEndedPublisherWon: 6,
  AwaitingFinalization: 7,
} as const;

const ESCROW_STATUS_LABEL: Record<number, string> = {
  0: "Awaiting your decision",
  1: "Completed",
  2: "Challenge period ended",
  3: "In dispute",
  4: "Awaiting retrial",
  5: "Dispute ended — buyer won",
  6: "Dispute ended — publisher won",
  7: "Awaiting finalization",
};

export function escrowStatusLabel(status: number): string {
  return ESCROW_STATUS_LABEL[status] ?? `Unknown (${status})`;
}

/** `approveDelivery` is only valid while the escrow is `AwaitingBuyerDecision`. */
export function canApproveDelivery(status: number): boolean {
  return status === ESCROW_STATUS.AwaitingBuyerDecision;
}

export const RATING_MIN = 0;
export const RATING_MAX = 10; // contract: require(rating < 11)

export function isValidRating(rating: number): boolean {
  return Number.isInteger(rating) && rating >= RATING_MIN && rating <= RATING_MAX;
}

/** Live `getEscrow` read (no cache — escrow status drives the state machine). */
export async function readEscrow(
  escrowId: bigint,
  deps: Pick<PurchaseWriteDeps, "publicClient">
): Promise<EscrowData> {
  return deps.publicClient.readContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "getEscrow",
    args: [escrowId],
  });
}

export interface ApproveDeliveryArgs {
  readonly escrowId: bigint;
  readonly rating: number;
}

/** Buyer settles early. Guards the rating client-side (mirrors
 *  `require(rating < 11)`) then writes `approveDelivery` → status flips to
 *  `Reviewed` and the seller is credited. */
export async function approveDelivery(
  args: ApproveDeliveryArgs,
  deps: PurchaseWriteDeps
): Promise<{ txHash: Hex; rating: number }> {
  if (!isValidRating(args.rating)) {
    throw new Error(`approveDelivery: rating must be an integer ${RATING_MIN}–${RATING_MAX}`);
  }
  const txHash = await deps.walletClient.writeContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "approveDelivery",
    args: [args.escrowId, args.rating],
    account: deps.walletAddr,
    chain: deps.walletChain,
  });
  await deps.publicClient.waitForTransactionReceipt({ hash: txHash });
  return { txHash, rating: args.rating };
}

export interface MyPurchase {
  readonly escrowId: bigint;
  readonly purchaseBlock: bigint;
}

/** `CopyPurchased` event. Exported so the B2 multi-listing enumeration
 *  (`purchases.ts`) reuses the exact ABI item / topic filter rather than
 *  re-declaring it. */
export const COPY_PURCHASED_EVENT = parseAbiItem(
  "event CopyPurchased(address indexed buyer, uint64 indexed listingIdx, uint256 escrowId)"
);

/** Per-chain lower bound for the `CopyPurchased` getLogs scan — now used ONLY by
 *  the retained chunked-scan fallbacks (sites 1–3) behind the M21.1 on-chain
 *  getters. The M22.6 Sepolia redeploy of `FHEListingsGate` landed at block
 *  11_077_733 — a safe floor: the address filter ignores anything before it, and
 *  a later redeploy only widens an empty prefix. Other chains scan from genesis
 *  (buying is Sepolia-only). Exported and shared with `purchases.ts` /
 *  `dispute.ts`. */
export const COPY_PURCHASED_FROM_BLOCK: Record<number, bigint> = {
  11155111: 11_077_733n, // sepolia (M22.6 deploy block)
};

/** Single-listing purchase restore (B1, site 2). Reads the on-chain
 *  `(listingIdx, buyer) → escrowId` reverse index (`buyerListingEscrowIdPlusOne`,
 *  stored `escrowId+1`; `0` ⇒ no purchase) plus the now-public
 *  `buyerToBlockNumberAtSale` for the finality countdown — both in one multicall
 *  — recovering the `escrowId` + purchase block a page reload drops. Falls back
 *  to the chunked `CopyPurchased` scan (M21.0) when the getters are absent (old
 *  deploy / wrong chain). NOT the B2 "all my purchases" enumeration —
 *  `purchases.ts` owns that. */
export async function findMyPurchase(
  args: { listingIdx: bigint; walletAddr: Address },
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<MyPurchase | null> {
  try {
    const [escrowIdPlusOne, purchaseBlock] = await Promise.all([
      deps.publicClient.readContract({
        address: FHEListingsGate.address,
        abi: FHEListingsGate.abi,
        functionName: "buyerListingEscrowIdPlusOne",
        args: [args.listingIdx, args.walletAddr],
      }),
      deps.publicClient.readContract({
        address: FHEListingsGate.address,
        abi: FHEListingsGate.abi,
        functionName: "buyerToBlockNumberAtSale",
        args: [args.listingIdx, args.walletAddr],
      }),
    ]);
    if (escrowIdPlusOne === 0n) return null;
    return { escrowId: escrowIdPlusOne - 1n, purchaseBlock };
  } catch (err) {
    if (!isMissingGetter(err)) throw err;
    return findMyPurchaseViaScan(args, deps);
  }
}

/** Chunked `CopyPurchased` fallback for `findMyPurchase` — used only when the
 *  reverse-index getters are absent. Filters by BOTH indexed topics (buyer,
 *  listingIdx) → at most one log (one purchase per wallet per listing). */
async function findMyPurchaseViaScan(
  args: { listingIdx: bigint; walletAddr: Address },
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<MyPurchase | null> {
  const logs = await getLogsChunked(deps.publicClient, {
    address: FHEListingsGate.address,
    event: COPY_PURCHASED_EVENT,
    args: { buyer: args.walletAddr, listingIdx: args.listingIdx },
    fromBlock: COPY_PURCHASED_FROM_BLOCK[deps.chainId] ?? 0n,
  });
  const log = logs[0];
  if (!log) return null;
  return {
    escrowId: log.args.escrowId as bigint,
    // Historical logs from a concrete range always carry a blockNumber.
    purchaseBlock: log.blockNumber ?? 0n,
  };
}
