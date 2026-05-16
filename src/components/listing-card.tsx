import { Link } from "wouter-preact";
import { hexToString, type ReadContractReturnType } from "viem";
import { FHEListingsGate } from "@/contracts";

type GetListingsReturn = ReadContractReturnType<typeof FHEListingsGate.abi, "getListings">;

type ListingData = GetListingsReturn[0][number];

interface ListingCardProps {
  listingIdx: GetListingsReturn[1][number];
  listing: ListingData;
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
export function ListingCard({ listingIdx, listing }: ListingCardProps) {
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

  return (
    <div class="relative flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 p-2 border border-base-300 rounded-box hover:shadow-md hover:border-primary transition-all group">
      {/* Left Side: Main Listing Info */}
      <div class="flex flex-col flex-1 gap-1">
        {/* Title & Card-wide Link */}
        <h4 class="m-0 text-xl font-bold leading-tight">
          <Link
            href={`/listings/${listingIdx}`}
            class="text-base-content no-underline group-hover:text-primary transition-colors focus:outline-none"
          >
            {/* Invisible pseudo-element stretches the link across the entire card */}
            <span class="absolute inset-0 z-0" aria-hidden="true" />
            {decodedTitle || "Untitled Listing"}
          </Link>
        </h4>

        {/* Publisher Info */}
        <div class="flex flex-wrap items-center gap-1.5 mt-1">
          <span class="text-sm text-base-content/70">by</span>
          <Link
            href={`/user/${listing.publisher}`}
            class="relative z-10 text-sm hover:text-primary font-mono"
            title={listing.publisher}
          >
            {shortPublisher}
          </Link>
          <span class="text-sm text-base-content/70">on {datePosted}</span>
        </div>

        {/* Metadata Badges */}
        <div class="flex flex-wrap items-center gap-2 mt-1">
          {!listing.exists && (
            <span class="badge badge-error badge-sm relative z-10">Unavailable</span>
          )}
          <span class="badge badge-ghost badge-sm relative z-10" title="Release Strategy">
            Strategy: {listing.releaseStrategy}
          </span>
          <span class="badge badge-ghost badge-sm relative z-10" title="Status">
            Status: {listing.status}
          </span>
        </div>
      </div>

      {/* Right Side: Pricing & Inventory */}
      <div class="flex flex-row sm:flex-col items-center sm:items-end gap-1 sm:pl-4 sm:border-l sm:border-base-200 w-full sm:w-auto">
        <div class="text-xl font-bold text-success relative z-10">{formattedPrice}</div>
        <div class="text-sm sm:hidden text-base-content/60 relative z-10 whitespace-nowrap">/</div>
        <div class="text-sm text-base-content/60 relative z-10 whitespace-nowrap">
          {listing.numCopies.toString()} copies available
        </div>
      </div>
    </div>
  );
}
