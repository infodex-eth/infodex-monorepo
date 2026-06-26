import { BusyButton } from "@/components/ui";
import { useListings } from "@/lib/listings/use-listings";
import ListingsGroup, { ListingsGroupSkeleton } from "../listings-group";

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
    total,
  } = useListings();

  const loadedCount = listings[1].length;

  return (
    <div>
      <h2 class="mb-4">Unsold Listings</h2>
      {/* Initial load (empty + fetching) → skeleton grid instead of a blank
          area; once any page lands we show the real group. A `loadMore` fetch
          keeps the "Load more" BusyButton spinner, so it never hits this. */}
      {loading && loadedCount === 0 ? (
        <ListingsGroupSkeleton />
      ) : (
        <ListingsGroup
          listings={listings}
          trustValuesBps={trustValuesBps}
          reservedStakeWei={reservedStakeWei}
          publisherLockedStakeWei={publisherLockedStakeWei}
          ratings={ratings}
        />
      )}
      {/* Linked-list pagination (M24.5 + M24.7): "showing X of Y" (Y =
          sentinelLength(0), the unsold count; absent → just "showing X") above
          the "Load more" button, which appends the next page until a short page
          proves the walk hit the end sentinel. No numbered pages. */}
      {(loadedCount > 0 || hasMore) && (
        <div class="mt-4 flex flex-col items-center gap-2">
          {loadedCount > 0 && (
            <p class="text-sm text-base-content/60 m-0">
              Showing {loadedCount}
              {total !== null ? ` of ${total}` : ""}
            </p>
          )}
          {hasMore && (
            <BusyButton busy={loading} onClick={() => loadMore()} class="btn-neutral">
              Load more
            </BusyButton>
          )}
        </div>
      )}
    </div>
  );
}
