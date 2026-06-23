// Pure helpers for the publisher's own listings view (`/account/published` +
// `/user/:address`). Two small, side-effect-free predicates the publisher
// surfaces need but that don't warrant a hook:
//
//   - `isUnderStaked(listing)` re-derives the EXACT on-chain stake gate
//     client-side from already-fetched `getListing` fields — no extra read.
//   - `isNotAPublisher(err)` classifies the `getPublisherProfile` revert so a
//     wallet that never published renders an empty state, not a read error.
//
// Both are colocated-tested in `publisher.test.ts` (the `labels.ts` /
// `manage.ts` pure-helper + vitest convention).

import { errMessage } from "@/lib/fmt";

/** `ListingStatus.Active` (0) — the active branch of the enum mapped by
 *  `LISTING_STATUS_LABEL` in `./labels` (0 Active · 1 Sold · 2 Delisted).
 *  Named so the predicate below reads as intent, not a magic `0`. */
const ACTIVE_STATUS = 0;

/** The subset of a `getListing` `Listing` the under-staked check reads. A real
 *  `ListingData` (the full struct) is structurally assignable to this — the
 *  predicate stays a pure function over already-fetched fields, no contract
 *  read of its own. `status` is the viem-decoded enum (a `number`); the three
 *  wei fields are `uint128` → `bigint`. */
export interface UnderStakeFields {
  readonly status: number;
  readonly stakedWei: bigint;
  readonly snapshotCourtCostWei: bigint;
  readonly snapshotDeterrenceWei: bigint;
}

/**
 * True when an **Active** listing's stake has fallen below its frozen dispute
 * cost — the same predicate the gate enforces. `snapshotCourtCostWei +
 * snapshotDeterrenceWei` is the per-listing slash-worth `createListing`
 * snapshots (kept in sync by `topUpStake`); a listing whose `stakedWei` dips
 * under it can't fully cover a dispute, so the badge warns the publisher to top
 * up. Strictly MORE accurate than sentinel-3 membership: a dispute slash can
 * drop `stakedWei` below threshold while the listing stays Active in sentinel 0,
 * which membership misses.
 *
 * Non-Active listings (Sold/Delisted) are never under-staked — Sold can't take
 * new buyers and Delisted has `stakedWei == 0` with no exposure — so the status
 * gate short-circuits them to `false`.
 */
export function isUnderStaked(listing: UnderStakeFields): boolean {
  return (
    Number(listing.status) === ACTIVE_STATUS &&
    listing.stakedWei < listing.snapshotCourtCostWei + listing.snapshotDeterrenceWei
  );
}

/** `getPublisherProfile` reverts `NotAPublisher` for any address that never
 *  registered — classify it (regex on the message, the codebase's custom-error
 *  convention) so callers render an empty state instead of surfacing a read
 *  error. Shared by `/user/:address` and `/account/published`. */
export function isNotAPublisher(err: unknown): boolean {
  return /NotAPublisher/i.test(errMessage(err));
}
