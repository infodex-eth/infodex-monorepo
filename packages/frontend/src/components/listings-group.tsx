import type { FHEListingsGate } from "@/contracts";
import type { ListingRating } from "@/lib/purchase";
import { ListingCard } from "./listing-card";
import type { ReadContractReturnType } from "viem";

export default function ListingsGroup({
  listings,
  trustValuesBps,
  reservedStakeWei,
  publisherLockedStakeWei,
  ratings,
}: {
  listings: ReadContractReturnType<typeof FHEListingsGate.abi, "getListings">;
  /** Per-listing trust value in basis points (0–10000) keyed by
   *  `listingIdx`. Parents batch this via `publicClient.multicall`. */
  trustValuesBps?: ReadonlyMap<bigint, number>;
  /** Per-listing reserved seller stake (Σ `reservedCoverageWei`), keyed by
   *  `listingIdx`. Batched alongside `trustValuesBps`. */
  reservedStakeWei?: ReadonlyMap<bigint, bigint>;
  /** Publisher's currently-locked aggregate stake (the reputation cap),
   *  keyed by `listingIdx`. Batched alongside `trustValuesBps`. */
  publisherLockedStakeWei?: ReadonlyMap<bigint, bigint>;
  /** Per-listing average-rating aggregate (`getListingRating`), keyed by
   *  `listingIdx`. Batched alongside `trustValuesBps`. */
  ratings?: ReadonlyMap<bigint, ListingRating>;
}) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
      {listings[0].map((listingObj, idx) => {
        const currentListingIdx = listings[1][idx];

        return (
          <ListingCard
            key={currentListingIdx}
            listingIdx={currentListingIdx}
            listing={listingObj}
            trustValueBps={trustValuesBps?.get(currentListingIdx)}
            reservedStakeWei={reservedStakeWei?.get(currentListingIdx)}
            publisherLockedStakeWei={publisherLockedStakeWei?.get(currentListingIdx)}
            rating={ratings?.get(currentListingIdx)}
          />
        );
      })}
    </div>
  );
}
