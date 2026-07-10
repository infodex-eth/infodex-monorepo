import { Link } from "wouter-preact";
import { Card, EmptyState } from "@/components/ui";
import ListingsFeedError from "@/components/listings-feed-error";
import ListingsGroup, { ListingsGroupSkeleton } from "@/components/listings-group";
import { useListings, type GetListingsReturn } from "@/lib/listings/use-listings";

// Show only the first few listings on the landing; "View all" routes to the
// full grid. The read itself is the same bounded newest-first `getListings`
// page as `ListingsPage` (via `useListings`) — only the rendered slice differs,
// so the preview shows the newest listings.
const PREVIEW_COUNT = 4;

export default function HomePage() {
  const {
    listings,
    trustValuesBps,
    reservedStakeWei,
    publisherLockedStakeWei,
    ratings,
    loading,
    error,
    retry,
  } = useListings();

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
        <h1 class="pb-2">Buy and sell information, anon.</h1>
        <p class="text-lg font-medium text-base-content/70">
          Permissionless. Arbitrated. On-chain.
        </p>
        <p class="max-w-2xl">
          infodex is a decentralized encrypted marketplace for digital goods. Every listing is
          encrypted end-to-end, every purchase settles through on-chain escrow, and an on-chain
          court arbitrates disputes - no central platform holds your keys or your funds.
        </p>
        <div class="flex flex-wrap gap-2">
          <Link href="/listings" class="btn btn-primary no-underline">
            Browse listings
          </Link>
          <Link href="/publish" class="btn btn-primary no-underline">
            Publish a listing
          </Link>
        </div>
      </section>

      {/* How it works — four cards, copy mirrored from src/content/about.md. The
          `text-lg font-semibold` overrides the global `h3` (text-3xl); the `m-0`
          neutralizes the global `p { pb-3 }`. No new components/imports. */}
      <section class="flex flex-col gap-4">
        <h2>How it works</h2>
        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Card class="p-4 flex flex-col gap-1.5">
            <h5>Publish</h5>
            <small>
              Your file is encrypted (AES-128-GCM) in your browser and the key is sealed on-chain
              with FHE, so only a buyer can recover it. The encrypted blob and its public
              description live permanently on Arweave.
            </small>
          </Card>
          <Card class="p-4 flex flex-col gap-1.5">
            <h5>Buy</h5>
            <small>
              Pay for the listing from your wallet in a single prompt. Download and decrypt the
              file.
            </small>
          </Card>
          <Card class="p-4 flex flex-col gap-1.5">
            <h5>Disputes</h5>
            <small>
              Within the challenge window a buyer can raise a dispute. An FHE-encrypted on-chain
              court rules on it, and staked collateral backs the outcome.
            </small>
          </Card>
          <Card class="p-4 flex flex-col gap-1.5">
            <h5>Burner identity</h5>
            <small>
              Write actions are signed by a burner key derived from one wallet signature, so
              publishing doesn't spam your wallet with prompts. It lives in memory only and is
              re-derived on demand.
            </small>
          </Card>
        </div>
      </section>

      <section class="flex flex-col gap-3">
        <div class="flex items-center justify-between gap-2">
          <h2>Latest listings</h2>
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
        ) : error ? (
          // Zero rows because the READ failed, not because none exist — the
          // home page never paginates, so without this card a failed load had
          // NO recovery path and masqueraded as "No listings yet" (the
          // 2026-07-08 incident's face). Genuine empty success (e.g.
          // localhost) still renders the plain empty state below.
          <ListingsFeedError onRetry={retry} />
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

      {/* Honest about v1 — a muted trust note (not an alert), mirroring the
          `## Honest about v1` section of src/content/about.md. */}
      <section>
        <Card class="p-4 flex flex-col gap-1.5 bg-base-200/40">
          <h5>Limitations in v1</h5>
          <small>
            This is an experimental testnet release. The v1 court is a small platform-controlled
            juror set, and to rule on a dispute a juror is granted decryption access to the disputed
            content. Anything that goes to dispute is disclosed to the platform in v1.{" "}
            <Link href="/notes/about" class="link">
              Read more
            </Link>
            .
          </small>
        </Card>
      </section>
    </div>
  );
}
