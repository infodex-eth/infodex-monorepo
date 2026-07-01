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

      {/* How it works — four cards, copy mirrored from src/content/about.md. The
          `text-lg font-semibold` overrides the global `h3` (text-3xl); the `m-0`
          neutralizes the global `p { pb-3 }`. No new components/imports. */}
      <section class="flex flex-col gap-4">
        <h2>How it works</h2>
        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Card class="p-4 flex flex-col gap-1.5">
            <h3 class="text-lg font-semibold">Publish</h3>
            <p class="text-sm text-base-content/70 m-0">
              Your file is encrypted in your browser (AES-128-GCM) and the key is sealed on-chain
              with FHE, so only an authorized buyer can recover it. The encrypted blob and a public
              description live permanently on Arweave.
            </p>
          </Card>
          <Card class="p-4 flex flex-col gap-1.5">
            <h3 class="text-lg font-semibold">Buy</h3>
            <p class="text-sm text-base-content/70 m-0">
              Pay the listing price into escrow from your wallet in a single prompt. After the
              seller's finality window you decrypt and download the file.
            </p>
          </Card>
          <Card class="p-4 flex flex-col gap-1.5">
            <h3 class="text-lg font-semibold">Disputes</h3>
            <p class="text-sm text-base-content/70 m-0">
              Within the challenge window a buyer can raise a dispute. An on-chain court rules on it,
              and staked collateral backs the outcome.
            </p>
          </Card>
          <Card class="p-4 flex flex-col gap-1.5">
            <h3 class="text-lg font-semibold">Burner identity</h3>
            <p class="text-sm text-base-content/70 m-0">
              Write actions are signed by a burner key derived from one wallet signature, so
              publishing doesn't spam your wallet with prompts. It lives in memory only and is
              re-derived on demand.
            </p>
          </Card>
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

      {/* Honest about v1 — a muted trust note (not an alert), mirroring the
          `## Honest about v1` section of src/content/about.md. */}
      <section>
        <Card class="p-4 flex flex-col gap-1.5 bg-base-200/40">
          <h3 class="text-lg font-semibold">Honest about v1</h3>
          <p class="text-sm text-base-content/70 m-0">
            This is an experimental testnet release. The v1 court is a small platform-controlled
            juror set, and to rule on a dispute a juror is granted decryption access to the disputed
            content — access that isn't revoked in v1. Don't publish anything you're unwilling to
            disclose to the platform operator.{" "}
            <Link href="/notes/about" class="link">
              Read more
            </Link>
            .
          </p>
        </Card>
      </section>
    </div>
  );
}
