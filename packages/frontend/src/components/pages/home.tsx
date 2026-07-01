import { Link } from "wouter-preact";
import { Card, EmptyState } from "@/components/ui";
import ListingsGroup, { ListingsGroupSkeleton } from "@/components/listings-group";
import { useListings, type GetListingsReturn } from "@/lib/listings/use-listings";

// Show only the first few listings on the landing; "View all" routes to the
// full grid. The read itself is the same bounded `getListings(0n, 10, false)`
// as `ListingsPage` (via `useListings`) — only the rendered slice differs.
const PREVIEW_COUNT = 4;

export default function HomePage() {
  const { listings, trustValuesBps, reservedStakeWei, publisherLockedStakeWei, ratings, loading } =
    useListings();

  // Slice the `[objs, idxs]` tuple to a preview subset; the aggregate Maps stay
  // full (keyed by `listingIdx`, so extra entries are harmless lookups).
  const previewListings: GetListingsReturn = [
    listings[0].slice(0, PREVIEW_COUNT),
    listings[1].slice(0, PREVIEW_COUNT),
  ];
  const hasListings = previewListings[0].length > 0;

  return (
    <div class="flex flex-col gap-8">
      <section>
        <h1 class="pb-2">Buy and sell information, privately.</h1>
        <p class="max-w-2xl">
          infodex is a decentralized marketplace for encrypted digital goods. Every listing is
          encrypted end-to-end, every purchase settles through on-chain escrow, and an on-chain
          court arbitrates disputes — no central platform holds your keys or your funds.
        </p>
        <div class="flex flex-wrap gap-2">
          <Link href="/listings" class="btn btn-neutral">
            Browse listings
          </Link>
          <Link href="/publish" class="btn btn-primary">
            Publish a listing
          </Link>
        </div>
      </section>

      <section class="flex flex-col gap-3">
        <div class="flex items-center justify-between gap-2">
          <h2>Available listings</h2>
          <Link href="/listings" class="link">
            View all
          </Link>
        </div>
        {hasListings ? (
          <ListingsGroup
            listings={previewListings}
            trustValuesBps={trustValuesBps}
            reservedStakeWei={reservedStakeWei}
            publisherLockedStakeWei={publisherLockedStakeWei}
            ratings={ratings}
          />
        ) : loading ? (
          <ListingsGroupSkeleton count={PREVIEW_COUNT} />
        ) : (
          <Card class="p-4">
            <EmptyState
              title="No listings yet"
              hint="Be the first to publish an encrypted listing."
            >
              <Link href="/publish" class="btn btn-primary btn-sm">
                Publish a listing
              </Link>
            </EmptyState>
          </Card>
        )}
      </section>
    </div>
  );
}
