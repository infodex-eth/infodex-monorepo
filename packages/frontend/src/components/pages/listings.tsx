import { FHEListingsGate } from "@/contracts";
import { useEffect, useState } from "preact/hooks";
import type { ReadContractReturnType } from "viem";
import type { ListingRating } from "@/lib/purchase";
import { useViem } from "../providers/viem-provider";
import ListingsGroup from "../listings-group";

export default function ListingsPage() {
  const client = useViem();

  const [listings, setListings] = useState<
    ReadContractReturnType<typeof FHEListingsGate.abi, "getListings">
  >([[], []]);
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

  // Use useEffect to automatically read the contract when the component mounts or client changes
  useEffect(() => {
    async function readContract() {
      try {
        // TODO (post-v1): under-staked surface — read sentinel 3 via
        // `getListings(3n, 10, false)` and surface a UI toggle.
        const listings_ = await client.readContract({
          address: FHEListingsGate.address,
          abi: FHEListingsGate.abi,
          functionName: "getListings",
          args: [0n, 10, false],
        });
        setListings(listings_);
      } catch (err) {
        console.error("Error reading contract:", err);
      }
    }

    readContract();
  }, [client]);

  // Batch the trust display reads per listing through viem's multicall
  // (publicClient has `batch.multicall = true`). One bounded round-trip per page
  // load (M21 invariant — no `getLogs`): `getTrustValue(idx)`,
  // `reservedStakeWei(idx)`, `publisherLockedStakeWei(publisher)`, and the M23.9
  // soft signal `getListingRating(idx)` join the same call (4 entries per
  // listing, decoded with stride 4). Results drop into Maps keyed by listingIdx;
  // a per-call failure just leaves that key unset so the card degrades to its
  // loading placeholder.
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

  return (
    <div>
      <h3>Unsold Listings</h3>
      <p>number: {listings[0].length}</p>
      <ListingsGroup
        listings={listings}
        trustValuesBps={trustValuesBps}
        reservedStakeWei={reservedStakeWei}
        publisherLockedStakeWei={publisherLockedStakeWei}
        ratings={ratings}
      />
    </div>
  );
}
