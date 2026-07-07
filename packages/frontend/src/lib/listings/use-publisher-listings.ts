// Publisher gallery feed (M23.10) — the `/user/:address` analog of `useListings`.
//
// Where `useListings` seeds from the global `getListings` cursor walk
// (newest-first), this hook is seeded from a publisher's own `listingsIdxs`
// (the `uint64[]` returned by `getPublisherProfile`) and resolves each into
// the same `ListingCard`-ready shape. It mirrors `use-listings.ts`'s bounded stride
// `multicall` (M21 bounded-reads invariant: getters + one bounded multicall,
// NEVER a `getLogs` scan) with two differences:
//   - seeded from an index list, so each idx ALSO needs `getListing(idx)` (the
//     global feed already handed back the listing objects);
//   - every listing here shares ONE publisher, so `publisherLockedStakeWei`
//     (the reputation cap) is read ONCE, not per stride.
// The multicall is CHUNKED so a publisher with a large gallery can't blow a
// single oversized batch.

import { useEffect, useState } from "preact/hooks";
import type { Address } from "viem";
import { FHEListingsGate } from "@/contracts";
import type { ListingRating } from "@/lib/purchase";
import { useViem } from "@/components/providers/viem-provider";
import type { GetListingsReturn, ListingsFeed } from "./use-listings";

/** Max listings resolved per `multicall` (4 reads each ⇒ ≤ 100 calls/batch). */
const CHUNK = 25;

export interface PublisherListingsFeed extends ListingsFeed {
  /** True while the multicall is in flight — distinguishes "still loading" from
   *  "every idx resolved to a delisted/garbage listing and was dropped". */
  readonly loading: boolean;
}

const EMPTY_FEED: PublisherListingsFeed = {
  listings: [[], []],
  trustValuesBps: new Map(),
  reservedStakeWei: new Map(),
  publisherLockedStakeWei: new Map(),
  ratings: new Map(),
  loading: false,
};

function chunk<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * Resolve a publisher's `listingsIdxs` into a `ListingsFeed` for `<ListingsGroup>`.
 * Returns the empty feed until the publisher + a non-empty index list are known.
 * A per-listing read failure drops just that card; the publisher's locked-stake
 * cap is fetched once and applied to every resolved listing.
 *
 * `reloadKey` (optional): bump it to force a re-read when the idx list is
 * unchanged but the underlying listings may have mutated in place — e.g. the
 * `/account/published` manager refreshing displayed stake after a top-up/delist
 * (the publisher index is append-only, so `idxKey` alone wouldn't change). The
 * read-only `/user/:address` gallery omits it.
 */
export function usePublisherListings(
  listingsIdxs: readonly bigint[],
  publisher: Address | null,
  reloadKey?: unknown
): PublisherListingsFeed {
  const client = useViem();
  const [feed, setFeed] = useState<PublisherListingsFeed>(EMPTY_FEED);

  // Key on the joined idx list so a fresh array ref with identical contents
  // doesn't re-fire the read every render.
  const idxKey = listingsIdxs.join(",");

  // Identity of the inputs the feed should reflect. The effect that resolves it
  // runs AFTER render, so on the render where the inputs just changed (e.g. the
  // first render after `getPublisherProfile` hands back the idx list) the feed
  // still holds the previous result. Comparing `wantKey` to the key the feed was
  // last resolved FOR (`doneKey`) makes `loading` correct from that very render,
  // so callers don't briefly paint a stale / "no listings" state before the
  // fetch has even started.
  const wantKey =
    publisher && listingsIdxs.length > 0
      ? `${publisher}:${idxKey}:${String(reloadKey)}`
      : "empty";
  const [doneKey, setDoneKey] = useState<string | null>(null);

  useEffect(() => {
    if (!publisher || listingsIdxs.length === 0) {
      setFeed(EMPTY_FEED);
      setDoneKey("empty");
      return;
    }
    let cancelled = false;
    setFeed({ ...EMPTY_FEED, loading: true });

    async function read() {
      try {
        // The reputation cap is per-publisher, constant across this gallery —
        // one bounded point-read, applied to every resolved listing below.
        const lockedRead = client
          .readContract({
            address: FHEListingsGate.address,
            abi: FHEListingsGate.abi,
            functionName: "publisherLockedStakeWei",
            args: [publisher!],
          })
          .catch(() => null);

        const objs: GetListingsReturn[0][number][] = [];
        const keptIdxs: bigint[] = [];
        const trust = new Map<bigint, number>();
        const reserved = new Map<bigint, bigint>();
        const rating = new Map<bigint, ListingRating>();

        // `listingsIdxs` is append-only (oldest→newest); resolve a reversed
        // copy so the gallery renders newest-first, matching the global feed.
        const newestFirstIdxs = [...listingsIdxs].reverse();
        for (const batch of chunk(newestFirstIdxs, CHUNK)) {
          const contracts = batch.flatMap((idx) => [
            {
              address: FHEListingsGate.address,
              abi: FHEListingsGate.abi,
              functionName: "getListing" as const,
              args: [idx] as const,
            },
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
              functionName: "getListingRating" as const,
              args: [idx] as const,
            },
          ]);
          const results = await client.multicall({ contracts });
          batch.forEach((idx, i) => {
            const lr = results[i * 4];
            const t = results[i * 4 + 1];
            const r = results[i * 4 + 2];
            const rt = results[i * 4 + 3];
            // Drop a listing the chain can't return (delisted/garbage idx) —
            // keeps the parallel objs/idxs arrays aligned for `<ListingsGroup>`.
            if (lr?.status !== "success") return;
            const listing = lr.result as GetListingsReturn[0][number];
            if (!listing.exists) return;
            objs.push(listing);
            keptIdxs.push(idx);
            if (t?.status === "success") trust.set(idx, Number(t.result as bigint));
            if (r?.status === "success") reserved.set(idx, r.result as bigint);
            if (rt?.status === "success") {
              const [sum, count] = rt.result as readonly [bigint, bigint];
              rating.set(idx, { sum, count });
            }
          });
        }

        const locked = (await lockedRead) as bigint | null;
        const lockedMap = new Map<bigint, bigint>();
        if (locked !== null) for (const idx of keptIdxs) lockedMap.set(idx, locked);

        if (cancelled) return;
        setFeed({
          listings: [objs, keptIdxs] as GetListingsReturn,
          trustValuesBps: trust,
          reservedStakeWei: reserved,
          publisherLockedStakeWei: lockedMap,
          ratings: rating,
          loading: false,
        });
        setDoneKey(wantKey);
      } catch (err) {
        console.error("usePublisherListings read failed:", err);
        if (!cancelled) {
          setFeed(EMPTY_FEED);
          setDoneKey(wantKey);
        }
      }
    }

    read();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, publisher, idxKey, reloadKey]);

  // `loading` stays true until the feed has been resolved for the CURRENT inputs
  // (see `wantKey`/`doneKey`) — so it's accurate on the first render after the
  // idx list changes, not one render late.
  return { ...feed, loading: doneKey !== wantKey };
}
