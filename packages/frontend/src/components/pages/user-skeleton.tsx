import { ListingsGroupSkeleton } from "@/components/listings-group";
import { Skeleton } from "@/components/ui";

/**
 * Full-page placeholder for `UserPage`, shown for the WHOLE load: `UserPage`
 * holds it until every async source has settled for the current profile (the
 * on-chain read, the Arweave manifest, and the gallery feed), then paints the
 * real page in a single render. So the page never reflows piecemeal — backdrop,
 * avatar, bio, rating and cards no longer appear one-by-one out of order.
 *
 * Mirrors the "ok" layout — root `flex flex-col gap-6`, backdrop + header, then
 * the listings section — including backdrop + avatar skeletons so a filled
 * profile's hero images swap in at the same size in that single paint. A
 * profile-less publisher (no avatar/backdrop) sees those collapse in the one
 * transition; the gallery size is unknown here, so a fixed 4 cards.
 *
 * `role="status"` announces once as "Loading profile"; inner boxes stay
 * `aria-hidden` so screen readers aren't spammed with empty pulsing boxes.
 */
export function UserPageSkeleton() {
  return (
    <div class="flex flex-col gap-6" role="status" aria-label="Loading profile">
      {/* Backdrop banner — real image is `w-full h-40 sm:h-48 ... rounded-box`
          (skeleton already rounds to --radius-box). */}
      <Skeleton class="w-full h-40 sm:h-48" />

      {/* Header — mirrors `flex flex-col sm:flex-row sm:items-start gap-4` */}
      <header class="flex flex-col sm:flex-row sm:items-start gap-4">
        {/* Avatar — real image is an 80px round `w-20 h-20 rounded-full`. */}
        <Skeleton class="w-20 h-20 rounded-full shrink-0" />
        <div class="flex flex-col gap-1 flex-1 min-w-0">
          {/* h3 display name: text-3xl line-box = 2.25rem */}
          <Skeleton class="h-9 w-48 max-w-full" />
          {/* font-mono text-sm address: line-box = 1.25rem */}
          <Skeleton class="h-5 w-32" />
        </div>
      </header>

      {/* Listings section — mirrors `<section class="flex flex-col gap-2">` */}
      <section class="flex flex-col gap-2">
        {/* h4 "Listings (N)": text-2xl line-box = 2rem */}
        <Skeleton class="h-8 w-40" />
        <ListingsGroupSkeleton count={4} />
      </section>

      <span class="sr-only">Loading publisher profile...</span>
    </div>
  );
}
