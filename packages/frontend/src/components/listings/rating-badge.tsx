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

/** `rating === undefined` ⇒ the batched read is still in flight (placeholder);
 *  `count == 0` ⇒ "No ratings yet"; otherwise the client-side average + count. */
export function RatingBadge({
  rating,
  class: cls = "",
}: {
  rating?: ListingRating;
  class?: string;
}) {
  if (rating === undefined) {
    return <span class={`loading loading-dots loading-xs ${cls}`} aria-label="loading rating" />;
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
