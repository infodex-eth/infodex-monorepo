import { Link } from "wouter-preact";
import { formatEther, hexToString, type ReadContractReturnType } from "viem";
import { FHEListingsGate } from "@/contracts";
import type { ListingRating } from "@/lib/purchase";
import { copiesLabel, listingStatusLabel, releaseStrategyLabel } from "@/lib/listings/labels";
import { fmtEth, trimEth } from "@/lib/format-eth";
import { Card, OverCommitWarning } from "@/components/ui";
import { RatingBadge } from "./listings/rating-badge";

type GetListingsReturn = ReadContractReturnType<typeof FHEListingsGate.abi, "getListings">;

type ListingData = GetListingsReturn[0][number];

interface ListingCardProps {
  listingIdx: GetListingsReturn[1][number];
  listing: ListingData;
  /** Basis-points trust value (0–10000) from `getTrustValue(idx)`. Pages
   *  that render the card batch this via `publicClient.multicall` and
   *  pass the result through; while loading the card renders a small
   *  placeholder. */
  trustValueBps?: number;
  /** Σ `reservedCoverageWei` over this listing's live escrows, from
   *  `reservedStakeWei(idx)`. Drives the reserved/free coverage split.
   *  `undefined` while the batched read is in flight. */
  reservedStakeWei?: bigint;
  /** Publisher's currently-locked aggregate stake (Σ `listing.stakedWei`),
   *  from `publisherLockedStakeWei(publisher)` — the reputation cap M-REP
   *  applies inside `getTrustValue`. `undefined` while in flight. */
  publisherLockedStakeWei?: bigint;
  /** Average-rating aggregate (`getListingRating(idx)`). A soft signal rendered
   *  distinct from the trust %. `undefined` while the batched read is in flight. */
  rating?: ListingRating;
}

/**
 * Renders a horizontally-oriented summary card for a single marketplace listing.
 *
 * The entire card acts as a clickable target routing to `/listings/:listingIdx`
 * using a block-link pattern. Nested interactive elements, such as the publisher
 * link (`/user/:publisher`), are elevated in the stacking context to allow
 * independent clicks without producing invalid nested `<a>` HTML tags.
 *
 * @param props - The component properties.
 * @param props.listingIdx - The unique index or ID of the listing on the smart contract.
 * @param props.listing - The dynamically parsed listing object containing title, publisher, price, and metadata.
 *
 * @returns A Preact element displaying the formatted listing card.
 *
 * @example
 * ```tsx
 * <ListingCard
 *   listingIdx={42}
 *   listing={listingObj}
 * />
 * ```
 */
export function ListingCard({
  listingIdx,
  listing,
  trustValueBps,
  reservedStakeWei,
  publisherLockedStakeWei,
  rating,
}: ListingCardProps) {
  // Decode the hex title to a normal string (strips trailing null bytes usually found in padding)
  const decodedTitle = hexToString(listing.title).replace(/\0/g, "");

  // Shorten publisher address (e.g., 0x1234...abcd)
  const shortPublisher = `${listing.publisher.slice(0, 6)}...${listing.publisher.slice(-4)}`;

  // Format price (Cents to Dollars)
  const priceVal = Number(listing.priceCentsUSD) / 100;
  const formattedPrice =
    listing.priceCentsUSD === 0n
      ? "Free"
      : new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: "USD",
        }).format(priceVal);

  // Format block timestamp to localized date string
  const datePosted = new Date(Number(listing.blockTimestampWhenPosted) * 1000).toLocaleDateString(
    undefined,
    {
      year: "numeric",
      month: "short",
      day: "numeric",
    }
  );

  const stakeEth = trimEth(formatEther(listing.stakedWei));
  const courtEth = trimEth(formatEther(listing.snapshotCourtCostWei));
  const deterrenceEth = trimEth(formatEther(listing.snapshotDeterrenceWei));
  const trustPct = trustValueBps === undefined ? null : (trustValueBps / 100).toFixed(1);

  // Honest-trust breakdown (M-REP, §2.2). `getTrustValue` is the on-chain source
  // of truth — never recomputed here. `freeStake = stakedWei − reservedStakeWei`
  // is the one client-side derivation (no on-chain getter for it). The reputation
  // term inside the bps is capped at `publisherLockedStakeWei`, so a publisher who
  // no longer locks slashable stake can't display reputation they don't back.
  const reserved = reservedStakeWei;
  const freeStakeWei =
    reserved !== undefined && listing.stakedWei > reserved ? listing.stakedWei - reserved : 0n;
  const noLockedStake = publisherLockedStakeWei === 0n;
  const trustTitle =
    `Stake ${stakeEth} ETH covers court ${courtEth} + deterrence ${deterrenceEth}.` +
    (publisherLockedStakeWei !== undefined
      ? ` Trust caps reputation at the ${fmtEth(publisherLockedStakeWei)} this publisher still locks — reserved coverage and unbacked reputation lower it.`
      : "");

  // Multi-copy over-commit warning (SR1 §3.1.5). NumCopiesCategory.One === 0;
  // values 1 (N) and 2 (Infinite) are multi-copy.
  const liveCommitWei =
    BigInt(listing.liveEscrowCount) *
    (listing.snapshotCourtCostWei + listing.snapshotDeterrenceWei);
  const isMultiCopy = listing.copies !== 0;
  const overCommitted = isMultiCopy && liveCommitWei > listing.stakedWei;

  return (
    <Card class="relative flex flex-col gap-2 p-2 hover:bg-base-200/50 transition-all group">
      <div class="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
        {/* Left Side: Main Listing Info */}
        <div class="flex flex-col flex-1 gap-1">
          {/* Title & Card-wide Link */}
          <h5 class="m-0">
            <Link
              href={`/listings/${listingIdx}`}
              class="text-base-content no-underline [.group:hover:not(:has(.hover-opt-out:hover))_&]:text-primary transition-colors focus:outline-none"
            >
              {/* Invisible pseudo-element stretches the link across the entire card */}
              <span class="absolute inset-0 z-0" aria-hidden="true" />
              {decodedTitle || "Untitled Listing"}
            </Link>
          </h5>

          {/* Publisher Info */}
          <div class="flex flex-wrap items-center gap-1.5 mt-1">
            <span class="text-sm text-base-content/70">by</span>
            <Link
              href={`/user/${listing.publisher}`}
              class="hover-opt-out relative z-10 text-sm hover:text-primary font-mono"
              title={listing.publisher}
            >
              {shortPublisher}
            </Link>
            <span class="text-sm text-base-content/70">on {datePosted}</span>
          </div>

          {/* Metadata Badges — mirror the detail page's labelled badges so the
              card never leaks raw enums (`Strategy: 0`, `Status: 0`). */}
          <div class="flex flex-wrap items-center gap-2 mt-1">
            {!listing.exists && (
              <span class="badge badge-error badge-sm relative z-10">Unavailable</span>
            )}
            <span class="badge badge-ghost badge-sm relative z-10" title="Status">
              Status: {listingStatusLabel(listing.status)}
            </span>
            <span class="badge badge-ghost badge-sm relative z-10" title="Release strategy">
              {releaseStrategyLabel(listing.releaseStrategy)}
            </span>
            <span class="badge badge-ghost badge-sm relative z-10" title="Copies">
              {copiesLabel(listing.copies)}
            </span>
          </div>
        </div>

        {/* Right Side: Pricing & Inventory & Trust */}
        <div class="flex flex-row sm:flex-col items-center sm:items-end gap-1 sm:pl-4 sm:border-l sm:border-base-content/25 w-full sm:w-auto">
          <div class="text-xl font-bold text-success relative z-10">{formattedPrice}</div>
          <div class="text-sm sm:hidden text-base-content/70 relative z-10 whitespace-nowrap">
            /
          </div>
          <div class="text-sm text-base-content/70 relative z-10 whitespace-nowrap">
            {listing.numCopies.toString()} copies available
          </div>
          <div class="text-sm relative z-10 flex flex-col items-start sm:items-end gap-0.5">
            <span title={trustTitle}>
              {trustPct === null ? (
                <span class="loading loading-dots loading-xs" aria-label="loading trust value" />
              ) : (
                <>
                  Trust: <span class="font-semibold">{trustPct}%</span>
                </>
              )}
            </span>
            {reserved !== undefined && (
              <span
                class="text-sm text-base-content/50 whitespace-nowrap"
                title="Free (unreserved) seller stake backs your copy unless a buyer reserves dedicated coverage. Reserved coverage legitimately lowers the liquid trust shown."
              >
                {fmtEth(freeStakeWei)} free · {fmtEth(reserved)} reserved
              </span>
            )}
            {noLockedStake && trustPct !== null && (
              <span
                class="text-sm text-warning whitespace-nowrap"
                title="This publisher locks no slashable stake, so past reputation doesn't count toward trust — only currently-backed capital does."
              >
                no locked stake
              </span>
            )}
            <RatingBadge rating={rating} class="text-sm whitespace-nowrap" />
          </div>
        </div>
      </div>

      {overCommitted && (
        <OverCommitWarning liveEscrowCount={listing.liveEscrowCount} class="w-full relative z-10" />
      )}
    </Card>
  );
}
