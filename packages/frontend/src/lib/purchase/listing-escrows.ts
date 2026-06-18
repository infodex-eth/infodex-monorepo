// Per-listing escrow enumeration (M22.7.4) — the publisher-side counterpart to
// `purchases.ts` (which is buyer-keyed).
//
// There is NO on-chain per-listing / per-seller escrow index — the only escrow
// collection the contracts expose is the buyer-keyed `getBuyerEscrows`
// (confirmed against `FHEListingsGate.sol`). So the only way to surface the
// disputes on a publisher's listing is to scan `CopyPurchased` filtered by its
// indexed `listingIdx`, extract the (non-indexed) `escrowId`, and `readEscrow`
// each. Bounded via `getLogsChunked` (≤9k-block windows, the M21 bounded-reads
// invariant) — never an unbounded `getLogs(deployBlock,"latest")`.
//
// The contract-address + indexed-`listingIdx` topic filter guarantees the logs
// are authentic and belong to this listing (`escrow.itemIdx === listingIdx`,
// `escrow.seller === listing.publisher` hold by construction at `buyListing`),
// so no post-fetch ownership re-check is needed.
//
// Impure (live reads) — covered by the manual Sepolia flow / M16, like
// `findMyPurchases`.

import { FHEListingsGate } from "@/contracts";

import type { PurchaseWriteDeps } from "./buy";
import {
  COPY_PURCHASED_EVENT,
  COPY_PURCHASED_FROM_BLOCK,
  readEscrow,
  type EscrowData,
} from "./escrow";
import { getLogsChunked } from "./log-scan";

export interface ListingEscrow {
  readonly escrowId: bigint;
  readonly escrow: EscrowData;
}

/** Enumerate every escrow created on `listingIdx` via the chunked `CopyPurchased`
 *  scan (filtered by the indexed listingIdx), then `readEscrow` each. One
 *  purchase = one escrow = one log, so no dedup is needed; a multi-copy listing
 *  yields one row per buyer. Sorted most-recent first (by `escrowId`, which is
 *  monotonic). Throws if the scan or a read fails — the caller surfaces it. */
export async function findListingEscrows(
  listingIdx: bigint,
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<ListingEscrow[]> {
  const logs = await getLogsChunked(deps.publicClient, {
    address: FHEListingsGate.address,
    event: COPY_PURCHASED_EVENT,
    args: { listingIdx },
    fromBlock: COPY_PURCHASED_FROM_BLOCK[deps.chainId] ?? 0n,
  });
  const escrowIds = logs.map((log) => log.args.escrowId as bigint);
  const escrows = await Promise.all(escrowIds.map((id) => readEscrow(id, deps)));
  return escrowIds
    .map((escrowId, i) => ({ escrowId, escrow: escrows[i] }))
    .sort((a, b) => (a.escrowId > b.escrowId ? -1 : a.escrowId < b.escrowId ? 1 : 0));
}
