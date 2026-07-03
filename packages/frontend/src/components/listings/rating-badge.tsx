// Average-rating badge (M23.9) — a soft, supplementary trust signal read from
// `getListingRating(idx) → (sum, count)` (M23.0) and rendered on the listing
// card, the listing-detail trust section, and the buy panel.
//
// Deliberately distinct (★ + "/10 · N ratings") from the hard `getTrustValue`
// coverage % so the two never read as the same number: the average is over RATED
// approvals only (auto-settled / disputed sales are excluded on-chain), so the
// count is always shown — a self-dealt "10/10 · 1 rating" then reads as the weak
// signal it is.

import { listingRatingAverage, type ListingRating } from "@/lib/purchase";
import { Skeleton } from "@/components/ui";

/** Two modes (D3):
 *  - `selfRating` set ⇒ the connected buyer's OWN 0–10 rating for one purchase
 *    ("★ N/10 · your rating"), decoded from the escrow's `ratingPlusOne`
 *    state (`escrowSelfRating`, M28 — replaced the `EscrowCompleted` scan).
 *  - else the listing AGGREGATE (`getListingRating`): `rating === undefined` ⇒
 *    read in flight (placeholder); `count == 0` ⇒ "No ratings yet"; otherwise the
 *    client-side average + count. */
export function RatingBadge({
  rating,
  selfRating,
  class: cls = "",
}: {
  rating?: ListingRating;
  selfRating?: number | null;
  class?: string;
}) {
  if (selfRating != null) {
    return (
      <span class={cls} title="The rating you gave this purchase.">
        <span aria-hidden="true">★ </span>
        <span class="font-semibold">{selfRating}</span>
        <span class="text-base-content/60">/10 · your rating</span>
      </span>
    );
  }
  if (rating === undefined) {
    // Wrap in the same `text-sm` span the resolved aggregate uses (via `cls`),
    // so the 20px line-box matches → no shift when the rating arrives.
    return (
      <span class={cls}>
        <Skeleton tag="span" class="inline-block h-[1em] w-32 align-middle" />
      </span>
    );
  }
  const avg = listingRatingAverage(rating);
  if (avg === null) {
    return <span class={`text-base-content/50 ${cls}`}>No ratings yet</span>;
  }
  const plural = rating.count === 1n ? "rating" : "ratings";
  return (
    <span
      class={cls}
      title="Average buyer rating across completed, rated purchases (auto-settled and disputed sales are excluded on-chain). A soft signal — separate from the staking-based Trust %."
    >
      <span aria-hidden="true">★ </span>
      <span class="font-semibold">{avg.toFixed(1)}</span>
      <span class="text-base-content/60">
        /10 · {rating.count.toString()} {plural}
      </span>
    </span>
  );
}
