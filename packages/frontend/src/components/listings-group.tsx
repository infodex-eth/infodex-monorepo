import type { FHEListingsGate } from "@/contracts";
import { ListingCard } from "./listing-card";
import type { ReadContractReturnType } from "viem";

export default function ListingsGroup({
  listings,
  trustValuesBps,
}: {
  listings: ReadContractReturnType<typeof FHEListingsGate.abi, "getListings">;
  /** Per-listing trust value in basis points (0–10000) keyed by
   *  `listingIdx`. Parents batch this via `publicClient.multicall`. */
  trustValuesBps?: ReadonlyMap<bigint, number>;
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
          />
        );
      })}
    </div>
  );
}
