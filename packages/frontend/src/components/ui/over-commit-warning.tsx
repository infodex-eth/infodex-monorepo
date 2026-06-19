// Multi-copy over-commit alert (SR1 §3.1.5), single-sourced in M23.4 from the
// identical blocks that were duplicated in `listing-card.tsx` and
// `listing-detail.tsx`. The page computes its own `overCommitted` boolean
// (`isMultiCopy && liveCommitWei > listing.stakedWei`) and renders this when
// true; `class` carries the per-site wrapper utilities (the card adds
// `w-full relative z-10`).

export interface OverCommitWarningProps {
  /** `listing.liveEscrowCount` — viem maps the small uint to `number`. */
  liveEscrowCount: number | bigint;
  /** Extra utility classes appended to the alert wrapper. */
  class?: string;
}

export function OverCommitWarning({ liveEscrowCount, class: className }: OverCommitWarningProps) {
  const base = "alert alert-warning text-sm";
  return (
    <div class={className ? `${base} ${className}` : base}>
      <span>
        Stake is over-committed across {liveEscrowCount.toString()} outstanding buyers — a later
        dispute may slash less than the headline trust value suggests.
      </span>
    </div>
  );
}
