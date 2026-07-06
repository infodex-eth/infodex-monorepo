// Per-listing escrow enumeration (M22.7.4) — the publisher-side counterpart to
// `purchases.ts` (which is buyer-keyed).
//
// PRIMARY (M24.7 / audit S2a): the on-chain per-listing escrow index —
// `getListingEscrowCount(listingIdx)` + paged `getListingEscrows(listingIdx,
// start, count)` under the 100-cap — then `readEscrow` each. Deterministic and
// bounded; mirrors `enumerateViaIndex` (`purchases.ts`) / `findDisputeId`
// (`dispute.ts`). The gate pushes one escrowId per `buyListing`, so the index is
// exact (one purchase = one escrow = one id, no dedup).
//
// FALLBACK (the M21 getter→scan pattern): when that getter is absent — an old
// deploy / the wrong chain (`isMissingGetter`) — scan `CopyPurchased` filtered
// by its indexed `listingIdx`, extract the (non-indexed) `escrowId`, and
// `readEscrow` each. Bounded via `getLogsChunked` (≤9k-block windows, the M21
// bounded-reads invariant; M24.5's S2b per-window retry already hardens it) —
// never an unbounded `getLogs(deployBlock,"latest")`. A transient (non-missing)
// fault RETHROWS — it never silently scans into `[]` (same contract as
// `findMyPurchases` / `findDisputeId`).
//
// Either path: the per-listing push at `buyListing` / the contract-address +
// indexed-`listingIdx` topic filter guarantee the escrows are authentic and
// belong to this listing (`escrow.itemIdx === listingIdx`, `escrow.seller ===
// listing.publisher` hold by construction at `buyListing`), so no post-fetch
// ownership re-check is needed.
//
// Impure (live reads) — covered by the manual Sepolia flow / M16, like
// `findMyPurchases`.

import { FHEListingsGate } from "@/contracts";

import type { PurchaseWriteDeps } from "./buy";
import { isResolvedDispute } from "./dispute";
import {
  COPY_PURCHASED_EVENT,
  COPY_PURCHASED_FROM_BLOCK,
  readEscrow,
  type EscrowData,
} from "./escrow";
import { getLogsChunked, isMissingGetter } from "./log-scan";

export interface ListingEscrow {
  readonly escrowId: bigint;
  readonly escrow: EscrowData;
  /** `wasFallback(escrowId)` — read ONLY for terminal-dispute escrows (status
   *  5|6), `undefined` otherwise. Same discriminator the buyer side threads
   *  (`MyPurchaseRow.wasFallback`): a genuine 50/50 fallback lands the SAME
   *  status 6 as a publisher win. */
  readonly wasFallback?: boolean;
}

/** Contract cap: `getListingEscrows` reverts `CantFetchMoreEscrowsThan` for
 *  `count == 0 || count > 100` (`MAX_LISTING_ESCROWS_IN_FETCH`, matches the
 *  buyer cap). Page the listing's escrow index under it. */
const LISTING_ESCROWS_PAGE = 100n;

/** Enumerate every escrow created on `listingIdx`, most-recent first (by
 *  `escrowId`, which is monotonic). PRIMARY path is the on-chain per-listing
 *  index (`getListingEscrowCount` + paged `getListingEscrows`); falls back to
 *  the chunked `CopyPurchased` scan only when that getter is absent
 *  (`isMissingGetter`) — a transient fault on the index read rethrows rather
 *  than silently scanning. One purchase = one escrow, so no dedup. Throws if the
 *  index read, the fallback scan, or a `readEscrow` fails — the caller surfaces
 *  it. */
export async function findListingEscrows(
  listingIdx: bigint,
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<ListingEscrow[]> {
  let escrowIds: bigint[];
  try {
    escrowIds = await enumerateViaIndex(listingIdx, deps);
  } catch (err) {
    if (!isMissingGetter(err)) throw err;
    escrowIds = await enumerateViaScan(listingIdx, deps);
  }

  const escrows = await Promise.all(escrowIds.map((id) => readEscrow(id, deps)));
  // Follow-on `wasFallback` batch (one multicall tick) for terminal-dispute
  // escrows only — non-terminal rows never pay the read, and a failed read
  // degrades that row to `undefined` (old deploy) rather than failing the set.
  const fallbacks = await Promise.all(
    escrows.map((escrow, i) =>
      isResolvedDispute(Number(escrow.status))
        ? deps.publicClient
            .readContract({
              address: FHEListingsGate.address,
              abi: FHEListingsGate.abi,
              functionName: "wasFallback",
              args: [escrowIds[i]],
            })
            .catch(() => undefined)
        : Promise.resolve(undefined)
    )
  );
  return escrowIds
    .map((escrowId, i) => ({ escrowId, escrow: escrows[i], wasFallback: fallbacks[i] }))
    .sort((a, b) => (a.escrowId > b.escrowId ? -1 : a.escrowId < b.escrowId ? 1 : 0));
}

/** Primary path (M24.7 / S2a): the on-chain per-listing escrow index. Pages
 *  `getListingEscrows` under the 100-cap; the getter returns escrowIds in
 *  append/ascending order (the caller re-sorts to escrowId-desc). */
async function enumerateViaIndex(
  listingIdx: bigint,
  deps: Pick<PurchaseWriteDeps, "publicClient">
): Promise<bigint[]> {
  const count = await deps.publicClient.readContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "getListingEscrowCount",
    args: [listingIdx],
  });
  if (count === 0n) return [];

  const escrowIds: bigint[] = [];
  for (let start = 0n; start < count; start += LISTING_ESCROWS_PAGE) {
    const remaining = count - start;
    const page = await deps.publicClient.readContract({
      address: FHEListingsGate.address,
      abi: FHEListingsGate.abi,
      functionName: "getListingEscrows",
      args: [listingIdx, start, remaining < LISTING_ESCROWS_PAGE ? remaining : LISTING_ESCROWS_PAGE],
    });
    escrowIds.push(...page);
  }
  return escrowIds;
}

/** Fallback path: the chunked `CopyPurchased` scan (M21.0), used only when the
 *  S2a getter is absent. Filtered by the indexed `listingIdx`; one purchase =
 *  one log = one escrow, so the escrowIds need no dedup. */
async function enumerateViaScan(
  listingIdx: bigint,
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<bigint[]> {
  const logs = await getLogsChunked(deps.publicClient, {
    address: FHEListingsGate.address,
    event: COPY_PURCHASED_EVENT,
    args: { listingIdx },
    fromBlock: COPY_PURCHASED_FROM_BLOCK[deps.chainId] ?? 0n,
  });
  return logs.map((log) => log.args.escrowId as bigint);
}
