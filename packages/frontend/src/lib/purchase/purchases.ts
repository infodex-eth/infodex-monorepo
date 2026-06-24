// "All my purchases" enumeration (B2, site 1).
//
// Enumerates every listing the connected wallet has bought via the on-chain
// per-buyer escrow index (M21.1): `getBuyerPurchaseCount` + paged
// `getBuyerEscrows`, then `readEscrow` each to recover its listing (`itemIdx`) +
// live status, grouped one-row-per-listing (most-recent escrow wins). Powers the
// /account "Purchased" tab. Falls back to the chunked `CopyPurchased` log scan
// (M21.0) when the getters are absent (old deploy / wrong chain) — gated by
// `isMissingGetter` so a transient RPC fault surfaces rather than silently
// scanning into an empty result.

import type { Address, ReadContractReturnType } from "viem";

import { FHEListingsGate } from "@/contracts";

import type { PurchaseWriteDeps } from "./buy";
import {
  COPY_PURCHASED_EVENT,
  COPY_PURCHASED_FROM_BLOCK,
  ESCROW_COMPLETED_EVENT,
  ESCROW_STATUS,
  RATING_NOT_RATED,
  readEscrow,
  type EscrowData,
} from "./escrow";
import { getLogsChunked, isMissingGetter } from "./log-scan";

type ListingData = ReadContractReturnType<typeof FHEListingsGate.abi, "getListing">;

/** Contract cap: `getBuyerEscrows` reverts `CantFetchMoreEscrowsThan` for
 *  `count == 0 || count > 100`. Page the buyer's escrow index under it. */
const BUYER_ESCROWS_PAGE = 100n;

/** Escrow statuses with a LIVE (unresolved) dispute — the only ones `groupByListing`
 *  surfaces ALONGSIDE the current purchase when an older escrow on the same listing
 *  is otherwise collapsed (D8). Mirrors `DISPUTE_ACTIVE_STATUSES` (my-listings) /
 *  `disputeActive` (purchased-listings); terminal `DisputeEnded*` and the
 *  pre/post-dispute statuses are NOT kept (they collapse as before). */
const STILL_DISPUTED: ReadonlySet<number> = new Set([
  ESCROW_STATUS.InDispute,
  ESCROW_STATUS.AwaitingRetrial,
  ESCROW_STATUS.AwaitingFinalization,
]);

export interface MyPurchaseRow {
  readonly listingIdx: bigint;
  readonly escrowId: bigint;
  readonly escrow: EscrowData;
  /** `undefined` when the listing read failed (e.g. removed) — the row still
   *  renders from the escrow, just without a title. */
  readonly listing?: ListingData;
}

/** One deduped purchase (the most-recent escrow per listing) before the listing
 *  read — the common shape both the getter and fallback paths produce. */
interface GroupedPurchase {
  readonly listingIdx: bigint;
  readonly escrowId: bigint;
  readonly escrow: EscrowData;
}

/** Enumerate every purchase the wallet has made on this chain, most recent
 *  first (sorted by `escrowId` — monotonic, so it replaces the old
 *  `purchaseBlock` sort which the getter path has no block for). Reads the
 *  on-chain escrow index; falls back to the chunked `CopyPurchased` scan when
 *  the getters are absent. Throws if both the index read and the fallback scan
 *  fail (the caller surfaces it); a per-listing read failure degrades that row's
 *  `listing` to `undefined` rather than failing the whole set. */
export async function findMyPurchases(
  args: { walletAddr: Address },
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<MyPurchaseRow[]> {
  let grouped: GroupedPurchase[];
  try {
    grouped = await enumerateViaIndex(args.walletAddr, deps);
  } catch (err) {
    if (!isMissingGetter(err)) throw err;
    grouped = await enumerateViaScan(args.walletAddr, deps);
  }

  // getListing per row, all in parallel → one multicall (the viem client is
  // configured with `batch: { multicall: true }`). getListing tolerates failure
  // (the listing may have been removed) → `listing` undefined for that row.
  const listings = await Promise.all(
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
  );

  const rows: MyPurchaseRow[] = grouped.map((g, i) => ({
    listingIdx: g.listingIdx,
    escrowId: g.escrowId,
    escrow: g.escrow,
    listing: listings[i],
  }));

  // Most recent purchase first.
  rows.sort((a, b) => (a.escrowId > b.escrowId ? -1 : a.escrowId < b.escrowId ? 1 : 0));
  return rows;
}

/** Scan the connected buyer's `EscrowCompleted` ratings into `escrowId → rating`
 *  (0–10), dropping the `RATING_NOT_RATED` (255) sentinel (D3). ONE bounded
 *  `getLogsChunked` scan filtered by the indexed `buyer` topic (server-side →
 *  only this buyer's logs), windowed ≤9k under the public-RPC cap.
 *
 *  Lower bound is the per-chain DEPLOY floor, not a sale block: `buyerToBlock-
 *  NumberAtSale` is keyed `(listingIdx, buyer)`, so a whole-buyer scan has no
 *  single sale-block floor (an older purchase's completion can predate a newer
 *  purchase's sale block). The floor + windowing satisfy the bounded-reads
 *  invariant (never an unbounded `deployBlock → latest` single call).
 *  `EscrowCompleted` has no seller topic, so this is buyer-only by construction —
 *  the publisher card reads the on-chain `getListingRating` aggregate instead. */
export async function findMyRatings(
  args: { walletAddr: Address },
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<Map<string, number>> {
  const logs = await getLogsChunked(deps.publicClient, {
    address: FHEListingsGate.address,
    event: ESCROW_COMPLETED_EVENT,
    args: { buyer: args.walletAddr },
    fromBlock: COPY_PURCHASED_FROM_BLOCK[deps.chainId] ?? 0n,
  });
  const ratings = new Map<string, number>();
  for (const log of logs) {
    const rating = Number(log.args.rating);
    if (rating === RATING_NOT_RATED) continue;
    ratings.set((log.args.escrowId as bigint).toString(), rating);
  }
  return ratings;
}

/** Primary path: the on-chain per-buyer escrow index (M21.1). Pages
 *  `getBuyerEscrows` under the 100-cap, reads each escrow (for its `itemIdx` +
 *  live status, in one multicall), and groups one-row-per-listing keeping the
 *  highest `escrowId` (most recent — e.g. a re-buy after expiry). */
async function enumerateViaIndex(
  walletAddr: Address,
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<GroupedPurchase[]> {
  const count = await deps.publicClient.readContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "getBuyerPurchaseCount",
    args: [walletAddr],
  });
  if (count === 0n) return [];

  const escrowIds: bigint[] = [];
  for (let start = 0n; start < count; start += BUYER_ESCROWS_PAGE) {
    const remaining = count - start;
    const page = await deps.publicClient.readContract({
      address: FHEListingsGate.address,
      abi: FHEListingsGate.abi,
      functionName: "getBuyerEscrows",
      args: [walletAddr, start, remaining < BUYER_ESCROWS_PAGE ? remaining : BUYER_ESCROWS_PAGE],
    });
    escrowIds.push(...page);
  }

  const escrows = await Promise.all(escrowIds.map((id) => readEscrow(id, deps)));
  return groupByListing(escrowIds.map((escrowId, i) => ({ escrowId, escrow: escrows[i] })));
}

/** Fallback path: the chunked `CopyPurchased` scan (M21.0), used only when the
 *  index getters are absent. One log = one escrow (`escrowId` unique), so read
 *  each escrow and funnel through the SAME `groupByListing` the index path uses —
 *  so the D8 concurrent-still-disputed rule holds on both paths. (Replaces the
 *  old block-based dedup-before-read: grouping now keys on `escrow.itemIdx`,
 *  which equals the event `listingIdx` by construction, and "most recent" is the
 *  monotonic `escrowId` rather than block height.) */
async function enumerateViaScan(
  walletAddr: Address,
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<GroupedPurchase[]> {
  const logs = await getLogsChunked(deps.publicClient, {
    address: FHEListingsGate.address,
    event: COPY_PURCHASED_EVENT,
    args: { buyer: walletAddr },
    fromBlock: COPY_PURCHASED_FROM_BLOCK[deps.chainId] ?? 0n,
  });

  const seen = new Set<string>();
  const escrowIds: bigint[] = [];
  for (const log of logs) {
    const escrowId = log.args.escrowId as bigint;
    const key = escrowId.toString();
    if (seen.has(key)) continue; // defensive — one CopyPurchased per escrow
    seen.add(key);
    escrowIds.push(escrowId);
  }
  const escrows = await Promise.all(escrowIds.map((id) => readEscrow(id, deps)));
  return groupByListing(escrowIds.map((escrowId, i) => ({ escrowId, escrow: escrows[i] })));
}

/** Group escrow rows one-per-listing (`escrow.itemIdx`), keeping the highest
 *  `escrowId` (the "current" purchase — e.g. a re-buy after expiry) per listing,
 *  PLUS any concurrent escrow on the same listing whose dispute is still LIVE
 *  (`STILL_DISPUTED`). Collapsing by listing alone hid an older copy whose
 *  dispute was unresolved when the buyer re-bought (only possible on an
 *  Infinite-copy listing) — D8. Resolved/terminal and pre-dispute older escrows
 *  still collapse into the current row. */
function groupByListing(
  rows: readonly { escrowId: bigint; escrow: EscrowData }[]
): GroupedPurchase[] {
  // Pass 1: the highest-escrowId ("current") purchase per listing.
  const currentByListing = new Map<string, GroupedPurchase>();
  for (const { escrowId, escrow } of rows) {
    const key = escrow.itemIdx.toString();
    const existing = currentByListing.get(key);
    if (!existing || escrowId > existing.escrowId) {
      currentByListing.set(key, { listingIdx: escrow.itemIdx, escrowId, escrow });
    }
  }

  // Pass 2: keep the current row + any OTHER still-disputed escrow on its listing.
  const out: GroupedPurchase[] = [...currentByListing.values()];
  for (const { escrowId, escrow } of rows) {
    const current = currentByListing.get(escrow.itemIdx.toString());
    if (!current || escrowId === current.escrowId) continue; // the current row is already kept
    if (STILL_DISPUTED.has(Number(escrow.status))) {
      out.push({ listingIdx: escrow.itemIdx, escrowId, escrow });
    }
  }
  return out;
}
