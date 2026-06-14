// "All my purchases" enumeration (B2).
//
// Generalizes the single-listing `findMyPurchase` (escrow.ts) to every listing
// the connected wallet has bought: scan `CopyPurchased` filtered by the
// `buyer` topic ONLY, group by `listingIdx` (one purchase per wallet per
// listing — defensively keep the highest-block log per group), then read each
// escrow's live status + the listing's title/status. Powers the /account
// "Purchased" tab. Reuses the exact event ABI + per-chain floor exported from
// `escrow.ts`.

import type { Address, ReadContractReturnType } from "viem";

import { FHEListingsGate } from "@/contracts";

import type { PurchaseWriteDeps } from "./buy";
import {
  COPY_PURCHASED_EVENT,
  COPY_PURCHASED_FROM_BLOCK,
  readEscrow,
  type EscrowData,
} from "./escrow";
import { getLogsChunked } from "./log-scan";

type ListingData = ReadContractReturnType<typeof FHEListingsGate.abi, "getListing">;

export interface MyPurchaseRow {
  readonly listingIdx: bigint;
  readonly escrowId: bigint;
  readonly purchaseBlock: bigint;
  readonly escrow: EscrowData;
  /** `undefined` when the listing read failed (e.g. removed) — the row still
   *  renders from the escrow, just without a title. */
  readonly listing?: ListingData;
}

/** Enumerate every purchase the wallet has made on this chain, most recent
 *  first. Throws if the `getLogs` scan fails (the caller surfaces it); a
 *  per-listing read failure degrades that row's `listing` to `undefined`
 *  rather than failing the whole set. */
export async function findMyPurchases(
  args: { walletAddr: Address },
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<MyPurchaseRow[]> {
  // Windowed under the public-RPC ≤10k-block getLogs cap (M21.0); resolves the
  // head internally, so no `toBlock`.
  const logs = await getLogsChunked(deps.publicClient, {
    address: FHEListingsGate.address,
    event: COPY_PURCHASED_EVENT,
    args: { buyer: args.walletAddr },
    fromBlock: COPY_PURCHASED_FROM_BLOCK[deps.chainId] ?? 0n,
  });

  // Group by listingIdx. One purchase per wallet per listing, but keep the
  // highest-block log per group defensively (e.g. a re-buy after expiry).
  const byListing = new Map<
    string,
    { listingIdx: bigint; escrowId: bigint; purchaseBlock: bigint }
  >();
  for (const log of logs) {
    const listingIdx = log.args.listingIdx as bigint;
    const escrowId = log.args.escrowId as bigint;
    const purchaseBlock = log.blockNumber ?? 0n;
    const key = listingIdx.toString();
    const existing = byListing.get(key);
    if (!existing || purchaseBlock > existing.purchaseBlock) {
      byListing.set(key, { listingIdx, escrowId, purchaseBlock });
    }
  }
  const grouped = [...byListing.values()];

  // readEscrow per row + getListing per row, all in parallel. The viem client
  // is configured with `batch: { multicall: true }`, so these concurrent reads
  // collapse into a single multicall. getListing tolerates failure (the listing
  // may have been removed) → `listing` undefined for that row.
  const [escrows, listings] = await Promise.all([
    Promise.all(grouped.map((g) => readEscrow(g.escrowId, deps))),
    Promise.all(
      grouped.map((g) =>
        deps.publicClient
          .readContract({
            address: FHEListingsGate.address,
            abi: FHEListingsGate.abi,
            functionName: "getListing",
            args: [g.listingIdx],
          })
          .catch(() => undefined)
      )
    ),
  ]);

  const rows: MyPurchaseRow[] = grouped.map((g, i) => ({
    listingIdx: g.listingIdx,
    escrowId: g.escrowId,
    purchaseBlock: g.purchaseBlock,
    escrow: escrows[i],
    listing: listings[i],
  }));

  // Most recent purchase first.
  rows.sort((a, b) =>
    a.purchaseBlock > b.purchaseBlock ? -1 : a.purchaseBlock < b.purchaseBlock ? 1 : 0
  );
  return rows;
}
