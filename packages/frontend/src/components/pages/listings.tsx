import { useListings } from "@/lib/listings/use-listings";
import ListingsGroup from "../listings-group";

export default function ListingsPage() {
  const { listings, trustValuesBps, reservedStakeWei, publisherLockedStakeWei, ratings } =
    useListings();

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
