import { BusyButton } from "@/components/ui";
import { useListings } from "@/lib/listings/use-listings";
import ListingsGroup from "../listings-group";

export default function ListingsPage() {
  const {
    listings,
    trustValuesBps,
    reservedStakeWei,
    publisherLockedStakeWei,
    ratings,
    loading,
    hasMore,
    loadMore,
  } = useListings();

  return (
    <div>
      <h3>Unsold Listings</h3>
      <ListingsGroup
        listings={listings}
        trustValuesBps={trustValuesBps}
        reservedStakeWei={reservedStakeWei}
        publisherLockedStakeWei={publisherLockedStakeWei}
        ratings={ratings}
      />
      {/* Linked-list pagination (M24.5): "Load more" appends the next page until
          a short page proves the walk hit the end sentinel. No numbered pages. */}
      {hasMore && (
        <div class="mt-4 flex justify-center">
          <BusyButton busy={loading} onClick={() => loadMore()} class="btn-neutral">
            Load more
          </BusyButton>
        </div>
      )}
    </div>
  );
}
