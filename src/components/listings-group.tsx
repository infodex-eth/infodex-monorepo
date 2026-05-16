import type { FHEListingsGate } from "@/contracts";
import { ListingCard } from "./listing-card";
import type { ReadContractReturnType } from "viem";

export default function ListingsGroup({
  listings,
}: {
  listings: ReadContractReturnType<typeof FHEListingsGate.abi, "getListings">;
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
          />
        );
      })}
    </div>
  );
}
