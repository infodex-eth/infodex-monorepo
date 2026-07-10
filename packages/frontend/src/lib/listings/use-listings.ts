// Shared unsold-listings feed read (M23.7). The `getListings` page walk + the
// per-listing trust/reserved/locked/rating `multicall` were duplicated between
// `ListingsPage` and the home-page preview; per design-rules "components over
// copies" (extract on the second occurrence) the read block lives here and both
// pages consume the hook.
//
// M24.5 (S1): the read is now a CURSOR-PAGINATED walk over the doubly-linked
// listings, not a single capped page. `/listings` used to read one
// `getListings(0n, 10, false)`, so the 11th+ unsold listing was unreachable and
// most inventory was invisible. `loadMore()` now fetches the next
// `getListings(cursorNode, PAGE_SIZE, true)` page (a backward `prev` walk, so
// the feed renders NEWEST-FIRST) and APPENDS it; a short page
// (`idxs.length < PAGE_SIZE`) proves the walk reached a sentinel = end of list
// (`hasMore = false`). The starting sentinel is a parameter, so the same walk
// serves sentinel 0 (unsold, the only v1 feed) and the future sentinel 3
// (under-staked) — no under-staked toggle UI ships in v1. Because it is a linked
// list this is load-more / accumulate, NOT random-access numbered pages.
//
// M21 bounded-reads invariant: every page is the capped on-chain getter + one
// bounded `multicall` — never an unbounded `getLogs`.

import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { PublicClient, ReadContractReturnType } from "viem";
import { FHEListingsGate } from "@/contracts";
import type { ListingRating } from "@/lib/purchase";
import { useViem } from "@/components/providers/viem-provider";

export type GetListingsReturn = ReadContractReturnType<typeof FHEListingsGate.abi, "getListings">;

/** Sentinel nodes occupy node idxs 0–3; a listing `li` lives at node `li + 4`.
 *  So the resume cursor after a page is its last `listingIdx + LISTING_NODE_OFFSET`
 *  (see `getListings` in `FHEListingsGate.sol` — the walk reads `node.prev`, so a
 *  start node is EXCLUSIVE and the cursor never re-fetches the prior tail). */
export const LISTING_NODE_OFFSET = 4n;
/** Sentinel node for the unsold-listings list (the only feed surfaced in v1). */
export const UNSOLD_SENTINEL_NODE = 0n;
/** Listings fetched per page. Must stay ≤ the contract `MAX_LISTINGS_IN_FETCH`
 *  (20) cap or `getListings` reverts `CantFetchMoreListingsThan`. */
export const PAGE_SIZE = 20;
/** Delay before the ONE automatic retry of a failed page read — long enough
 *  for a transient rate-limit / failover hiccup to clear, short enough that
 *  the user just sees a slightly longer skeleton. */
export const AUTO_RETRY_DELAY_MS = 2_000;

/** One page of the sentinel-rooted `getListings` walk plus its resume state. */
export interface ListingsPageResult {
  /** This page's listing structs (parallel to `idxs`). */
  readonly objs: GetListingsReturn[0];
  /** Each obj's canonical `listingIdx` (parallel to `objs`). */
  readonly idxs: GetListingsReturn[1];
  /** Node to pass as the next `getListings` start (`lastIdx + 4`), or `null`
   *  when this page was short → the walk reached a sentinel (end of list). */
  readonly nextCursor: bigint | null;
}

/** Just the read seam, so the page walk is unit-testable with a plain mock
 *  (mirrors `log-scan.ts`'s `Pick<PublicClient, …>` seam + `purchases.test.ts`). */
type ListingsReader = Pick<PublicClient, "readContract">;

/**
 * Fetch one capped `getListings(cursorNode, pageSize, true)` page — a backward
 * `prev` walk, so pages arrive NEWEST-FIRST (a sentinel head's `prev` is the
 * tail = newest listing) — and derive the resume cursor. The walk is EXCLUSIVE
 * of `cursorNode` (the getter reads `node.prev` first), so passing the prior
 * page's `nextCursor` resumes with no duplication. A short page
 * (`idxs.length < pageSize`) means the traversal hit a sentinel →
 * `nextCursor = null`. `cursorNode` is the starting sentinel on the first call
 * (0 unsold / 3 under-staked) and the prior page's `nextCursor` thereafter.
 * Pure (no React) so the hook composes it and the test drives it.
 */
export async function fetchListingsPage(
  client: ListingsReader,
  cursorNode: bigint,
  pageSize: number
): Promise<ListingsPageResult> {
  const [objs, idxs] = (await client.readContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "getListings",
    args: [cursorNode, pageSize, true],
  })) as GetListingsReturn;
  // A full page might have more behind it; a short page reached a sentinel.
  const nextCursor =
    idxs.length < pageSize ? null : idxs[idxs.length - 1] + LISTING_NODE_OFFSET;
  return { objs, idxs, nextCursor };
}

/**
 * Read the `sentinelLength` count (M24.6 S3) for a sentinel list — the "Y" of
 * the "showing X of Y" feed total. `listId` is the `uint8` sentinel axis (0 =
 * unsold, 1 = sold, 2 = delisted, 3 = under-staked), which COINCIDES with the
 * sentinel-head node value at 0–3 (NOT with the roaming `LISTING_NODE_OFFSET`
 * resume cursor — `listId >= 4` reverts `SentinelIdxOOB`). Returns `null` on ANY
 * failure: the getter is absent on older deploys and the total is a pure nicety
 * (the short-page sentinel-stop remains the only walk terminator — audit note
 * #7), so the page degrades to "showing X" rather than erroring. Pure (no React)
 * so the hook composes it and the test drives it (mirrors `fetchListingsPage`).
 */
export async function fetchSentinelLength(
  client: ListingsReader,
  listId: bigint
): Promise<number | null> {
  try {
    const len = (await client.readContract({
      address: FHEListingsGate.address,
      abi: FHEListingsGate.abi,
      functionName: "sentinelLength",
      args: [Number(listId)],
    })) as bigint;
    return Number(len);
  } catch {
    return null;
  }
}

export interface ListingsFeed {
  /** `[listingObjs, listingIdxs]` accumulated across the loaded pages (sentinel
   *  0 = unsold). `[[], []]` until the first page resolves. */
  listings: GetListingsReturn;
  /** Per-listing trust value in basis points (0–10000), keyed by `listingIdx`. */
  trustValuesBps: ReadonlyMap<bigint, number>;
  /** Per-listing reserved seller stake (Σ `reservedCoverageWei`), keyed by `listingIdx`. */
  reservedStakeWei: ReadonlyMap<bigint, bigint>;
  /** Publisher's currently-locked aggregate stake (the reputation cap), keyed by `listingIdx`. */
  publisherLockedStakeWei: ReadonlyMap<bigint, bigint>;
  /** Per-listing average-rating aggregate (`getListingRating`), keyed by `listingIdx`. */
  ratings: ReadonlyMap<bigint, ListingRating>;
}

/** `useListings` adds cursor-pagination controls on top of the shared feed.
 *  They live here, NOT on `ListingsFeed`, because `usePublisherListings` extends
 *  `ListingsFeed` differently (index-seeded, no cursor). */
export interface PaginatedListingsFeed extends ListingsFeed {
  /** True while a page fetch (initial load or `loadMore`) is in flight —
   *  including the short automatic-retry window after a first failure. */
  loading: boolean;
  /** True until a short page proves the walk reached the end sentinel. */
  hasMore: boolean;
  /** Terminal page-read failure: set only after the ONE automatic retry also
   *  failed (RPC-resilience track — a swallowed failure used to render as a
   *  fake-empty "No listings yet"). Cleared by the next successful page,
   *  `retry()`, or a feed reset. The cursor does NOT advance on failure, so
   *  retrying resumes exactly where the walk stopped. */
  error: unknown;
  /** Clear `error` and re-attempt the failed page from the un-advanced
   *  cursor (fresh auto-retry budget). */
  retry: () => void;
  /** Fetch + append the next page. No-op while a fetch is in flight or once
   *  `hasMore` is false. */
  loadMore: () => void;
  /** The walked sentinel's on-chain listing count (`sentinelLength`; listId 0 =
   *  unsold, the v1 feed) for "showing X of Y", or `null` when the count read
   *  failed / the getter is absent (old deploy) → the page degrades to
   *  "showing X". A NICETY: the walk's terminal condition stays the short-page
   *  sentinel-stop, never this. Lives on `PaginatedListingsFeed` (not the shared
   *  `ListingsFeed`) because the index-seeded `usePublisherListings` has no
   *  global-sentinel total. */
  total: number | null;
}

/**
 * Reads the unsold-listings feed (cursor-paginated) and the per-listing
 * trust-display aggregates in bounded round-trips. Shared by `ListingsPage` (full
 * grid + "Load more") and `HomePage` (sliced preview, never paginates) so the
 * read pattern is single-sourced.
 *
 * `sentinelNode` parameterizes the linked-list head: `0` (unsold) is the v1
 * default; `3` (under-staked) is wired through but has no UI yet.
 */
export function useListings(sentinelNode: bigint = UNSOLD_SENTINEL_NODE): PaginatedListingsFeed {
  const client = useViem();

  const [listings, setListings] = useState<GetListingsReturn>([[], []]);
  const [trustValuesBps, setTrustValuesBps] = useState<ReadonlyMap<bigint, number>>(new Map());
  // Per-listing reserved seller stake (Σ `reservedCoverageWei` over live escrows)
  // and the publisher's currently-locked aggregate (Σ `listing.stakedWei`). Both
  // keyed by `listingIdx` so the card looks them up exactly like `trustValuesBps`.
  const [reservedStakeWei, setReservedStakeWei] = useState<ReadonlyMap<bigint, bigint>>(new Map());
  const [publisherLockedStakeWei, setPublisherLockedStakeWei] = useState<
    ReadonlyMap<bigint, bigint>
  >(new Map());
  // Per-listing average-rating aggregate (`getListingRating(idx) → (sum, count)`),
  // keyed by `listingIdx` like the others. A soft signal rendered on the card.
  const [ratings, setRatings] = useState<ReadonlyMap<bigint, ListingRating>>(new Map());
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(true);
  // Terminal page-read failure — only set after the automatic retry below also
  // failed. The RPC-resilience fix: a failed read used to be console-only, so
  // the UI rendered the empty grid as a fake "No listings yet".
  const [error, setError] = useState<unknown>(null);
  // The walked sentinel's on-chain count for "showing X of Y" (M24.7). `null`
  // until read (and on any failure — see `fetchSentinelLength`).
  const [total, setTotal] = useState<number | null>(null);

  // Cursor + in-flight + generation live in refs so `loadMore` is a stable,
  // race-free callback (no stale-closure reads of cursor/loading). `cursor`
  // starts at the sentinel node and advances to `lastIdx + 4`; `null` once a
  // short page proves the walk reached a sentinel (end of list). `gen` is bumped
  // on every reset (client/sentinel change or unmount) so a page still in flight
  // across a reset can't append stale rows or advance the wrong cursor.
  const cursorRef = useRef<bigint | null>(sentinelNode);
  const inFlightRef = useRef(false);
  const genRef = useRef(0);
  // Pending auto-retry timer (attempt 0 failed, attempt 1 scheduled). Cleared
  // on reset so a chain switch can't resurrect a stale retry.
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const runLoad = useCallback(
    async (attempt: number) => {
      if (inFlightRef.current) return;
      const cursor = cursorRef.current;
      if (cursor === null) return; // walk already reached the end sentinel
      const gen = genRef.current;
      inFlightRef.current = true;
      setLoading(true);
      try {
        const page = await fetchListingsPage(client, cursor, PAGE_SIZE);
        if (gen !== genRef.current) return; // superseded by a reset — drop the page
        cursorRef.current = page.nextCursor;
        setError(null);
        setHasMore(page.nextCursor !== null);
        if (page.idxs.length > 0) {
          // Merge appended pages INTO `listings` state (not a side array) so the
          // multicall effect below re-fires and resolves badges for every new row.
          setListings((prev) => [
            [...prev[0], ...page.objs],
            [...prev[1], ...page.idxs],
          ] as GetListingsReturn);
        }
        inFlightRef.current = false;
        setLoading(false);
      } catch (err) {
        console.error("Error reading listings page:", err);
        if (gen !== genRef.current) return; // reset owns the flags now
        inFlightRef.current = false;
        if (attempt === 0) {
          // One short automatic retry before surfacing — transient RPC blips
          // (rate limits, a mid-failover hiccup) recover without the user ever
          // seeing an error. `loading` stays true so the skeleton/spinner rides
          // through the retry window instead of flashing an error card.
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (gen === genRef.current) void runLoadRef.current(1);
          }, AUTO_RETRY_DELAY_MS);
          return;
        }
        setError(err);
        setLoading(false);
      }
    },
    [client]
  );
  // Self-reference seam for the retry timer: a useCallback can't close over
  // itself, and Preact renders synchronously, so a render-time ref assign is
  // race-free.
  const runLoadRef = useRef(runLoad);
  runLoadRef.current = runLoad;

  const loadMore = useCallback(() => {
    void runLoad(0);
  }, [runLoad]);

  // Clear the surfaced error and re-attempt from the un-advanced cursor with a
  // fresh auto-retry budget. (While `error` is set nothing is in flight and no
  // retry timer is pending — the timer only lives in the pre-error window.)
  const retry = useCallback(() => {
    setError(null);
    void runLoad(0);
  }, [runLoad]);

  // Reset + load the first page on mount and whenever the client (chain) or
  // starting sentinel changes. Bumping `gen` invalidates any page in flight.
  useEffect(() => {
    genRef.current += 1;
    const gen = genRef.current;
    cursorRef.current = sentinelNode;
    inFlightRef.current = false;
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setListings([[], []]);
    setHasMore(true);
    setError(null);
    loadMore();
    return () => {
      // Invalidate an in-flight page on unmount / before the next reset so it
      // can't setState late; drop any pending auto-retry with it.
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (genRef.current === gen) genRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, sentinelNode]);

  // Read the walked sentinel's total once per feed reset (client/sentinel
  // change) for "showing X of Y" (M24.7). Decoupled from the page walk: keyed on
  // `[client, sentinelNode]` so it does NOT re-fire per appended page (unlike the
  // trust multicall below), and a missing getter / read failure degrades to
  // `null` (→ "showing X") via `fetchSentinelLength` rather than affecting the
  // feed. The sentinel HEAD value (0–3) is the `sentinelLength` listId — for the
  // v1 default (`UNSOLD_SENTINEL_NODE`) this is `sentinelLength(0)`.
  useEffect(() => {
    let cancelled = false;
    setTotal(null);
    fetchSentinelLength(client, sentinelNode).then((t) => {
      if (!cancelled) setTotal(t);
    });
    return () => {
      cancelled = true;
    };
  }, [client, sentinelNode]);

  // Batch the trust display reads per listing through viem's multicall
  // (publicClient has `batch.multicall = true`). One bounded round-trip per
  // `listings` change (M21 invariant — no `getLogs`): `getTrustValue(idx)`,
  // `reservedStakeWei(idx)`, `publisherLockedStakeWei(publisher)`, and the M23.9
  // soft signal `getListingRating(idx)` join the same call (4 entries per
  // listing, decoded with stride 4). Keyed on `[client, listings]`, so each
  // appended page (M24.5 `loadMore`) re-fires this and recomputes the Maps over
  // the full accumulated set — every appended row resolves its badges (a per-page
  // multicall + Map merge is an allowed optimization; the recompute is acceptable
  // for launch). Results drop into Maps keyed by listingIdx; a per-call failure
  // just leaves that key unset so the card degrades to its loading placeholder.
  useEffect(() => {
    const objs = listings[0];
    const idxs = listings[1];
    if (idxs.length === 0) {
      setTrustValuesBps(new Map());
      setReservedStakeWei(new Map());
      setPublisherLockedStakeWei(new Map());
      setRatings(new Map());
      return;
    }
    async function readTrustValues() {
      try {
        const contracts = idxs.flatMap((idx, i) => [
          {
            address: FHEListingsGate.address,
            abi: FHEListingsGate.abi,
            functionName: "getTrustValue" as const,
            args: [idx] as const,
          },
          {
            address: FHEListingsGate.address,
            abi: FHEListingsGate.abi,
            functionName: "reservedStakeWei" as const,
            args: [idx] as const,
          },
          {
            address: FHEListingsGate.address,
            abi: FHEListingsGate.abi,
            functionName: "publisherLockedStakeWei" as const,
            args: [objs[i].publisher] as const,
          },
          {
            address: FHEListingsGate.address,
            abi: FHEListingsGate.abi,
            functionName: "getListingRating" as const,
            args: [idx] as const,
          },
        ]);
        const results = await client.multicall({ contracts });
        const trust = new Map<bigint, number>();
        const reserved = new Map<bigint, bigint>();
        const locked = new Map<bigint, bigint>();
        const rating = new Map<bigint, ListingRating>();
        idxs.forEach((idx, i) => {
          const t = results[i * 4];
          const r = results[i * 4 + 1];
          const l = results[i * 4 + 2];
          const rt = results[i * 4 + 3];
          if (t?.status === "success") trust.set(idx, Number(t.result as bigint));
          if (r?.status === "success") reserved.set(idx, r.result as bigint);
          if (l?.status === "success") locked.set(idx, l.result as bigint);
          if (rt?.status === "success") {
            const [sum, count] = rt.result as readonly [bigint, bigint];
            rating.set(idx, { sum, count });
          }
        });
        setTrustValuesBps(trust);
        setReservedStakeWei(reserved);
        setPublisherLockedStakeWei(locked);
        setRatings(rating);
      } catch (err) {
        console.error("Error reading trust values:", err);
      }
    }
    readTrustValues();
  }, [client, listings]);

  return {
    listings,
    trustValuesBps,
    reservedStakeWei,
    publisherLockedStakeWei,
    ratings,
    loading,
    hasMore,
    error,
    retry,
    loadMore,
    total,
  };
}
