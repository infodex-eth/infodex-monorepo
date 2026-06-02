// v1 appeal-CTA copy panel (M13.1).
//
// MOUNTED BY: `appeal-modal.tsx` (B3) — the buyer's appeal modal embeds this
// panel so a majority-loser's appeal CTA carries the v1 court mechanics prose
// without re-deriving it. (Written ahead of that surface in M13.1; exported
// precisely so the dispute UI could drop it in, which B3 now does.)
//
// The copy is authoritative against `game-theory.md` (court spec) and
// M13.1's "v1 appeal CTA copy" bullet. It explains:
//   - the v1 voter set is `{admin, ai1, ai2}` and an appeal re-polls
//     the same wallets (no juror rotation in v1; M19 fixes this);
//   - the per-round cost (`2× courtCostWei` round 1, `4× courtCostWei`
//     round 2);
//   - the asymmetric settlement of each round's contributions:
//     - **own top-up half**: recoverable if the appellant ends as the
//       final winner of the entire dispute; forfeited to jurors if
//       they end as the final loser;
//     - **contingent contribution to the opponent half**: refunded to
//       the appellant if they end as the final loser; flows to jurors
//       with the opponent's forfeited stake if they end as the final
//       winner;
//   - winning round N is NOT enough — the opponent can re-appeal and
//     flip the verdict in round N+1, in which case the round-N own
//     top-up is forfeited and only the contingent comes back;
//   - tie / no-majority appeals are free and route to re-vote or the
//     50/50 fallback after a second no-majority.

import { formatEther } from "viem";

export type AppellantSide = "buyer" | "publisher";

export interface AppealCtaContent {
  readonly heading: string;
  readonly voterSet: string;
  readonly roundCostLabel: string;
  readonly roundCostWei: bigint;
  readonly roundCostEth: string;
  readonly ownTopUpHalfWei: bigint;
  readonly contingentHalfWei: bigint;
  readonly ownTopUpExplainer: string;
  readonly contingentExplainer: string;
  readonly winningNotEnoughWarning: string;
  readonly tieAppealNote: string;
}

export interface AppealCtaPanelProps {
  readonly snapshotCourtCostWei: bigint;
  readonly appellantSide: AppellantSide;
  /** 0 = first appeal (round 1, costs `2× courtCostWei`).
   *  1 = second appeal (round 2, costs `4× courtCostWei`). */
  readonly currentRound: 0 | 1;
}

/** Pure content builder — tested separately so the copy doesn't drift
 *  silently before the dispute UI ships and starts exercising the
 *  component. */
export function appealCtaContent({
  snapshotCourtCostWei,
  appellantSide,
  currentRound,
}: AppealCtaPanelProps): AppealCtaContent {
  const multiplier = currentRound === 0 ? 2n : 4n;
  const roundCostWei = snapshotCourtCostWei * multiplier;
  const ownTopUpHalfWei = roundCostWei / 2n;
  const contingentHalfWei = roundCostWei - ownTopUpHalfWei;
  const opponentLabel = appellantSide === "buyer" ? "publisher" : "buyer";
  const sideLabel = appellantSide === "buyer" ? "buyer" : "publisher";

  return {
    heading: `Appeal as ${sideLabel} — round ${currentRound + 1} of 2`,
    voterSet:
      "v1 appeals re-poll the same fast-lane voter set: {admin, ai1, ai2}. There is no juror rotation in v1 " +
      "(M19's token-based juror pool fixes that). A clean majority verdict is unlikely to flip unless you bring " +
      "new evidence the AI oracles will weigh differently.",
    roundCostLabel: `Round ${currentRound + 1} cost`,
    roundCostWei,
    roundCostEth: formatEther(roundCostWei),
    ownTopUpHalfWei,
    contingentHalfWei,
    ownTopUpExplainer:
      `Own top-up (${formatEther(ownTopUpHalfWei)} ETH): refunded if you end as the final winner of the entire ` +
      "dispute. Forfeited to jurors if you end as the final loser.",
    contingentExplainer:
      `Contingent contribution to the ${opponentLabel} half (${formatEther(contingentHalfWei)} ETH): refunded ` +
      `if you end as the final loser. Stays in the ${opponentLabel}'s stake — and flows to jurors with the ` +
      `${opponentLabel}'s forfeited stake — if you end as the final winner.`,
    winningNotEnoughWarning:
      `Winning round ${currentRound + 1} is NOT enough. The ${opponentLabel} can re-appeal and flip the verdict ` +
      `in round ${currentRound + 2}; if that happens your round-${currentRound + 1} own top-up is forfeited and ` +
      `only the contingent you sponsored to the ${opponentLabel} comes back.`,
    tieAppealNote:
      "Tie or no-majority appeals are free and buyer-only (reuses your already-staked courtCost from the prior " +
      "round). A second no-majority routes to the 50/50 fallback split with all court-stake refunded.",
  };
}

export function AppealCtaPanel(props: AppealCtaPanelProps) {
  const c = appealCtaContent(props);
  return (
    <div class="card bg-base-200 border border-base-300 mt-2">
      <div class="card-body gap-2">
        <h4 class="card-title m-0 text-base">{c.heading}</h4>
        <p class="text-sm text-base-content/80 m-0">{c.voterSet}</p>
        <div class="text-sm flex items-baseline gap-2">
          <span class="font-semibold">{c.roundCostLabel}:</span>
          <span class="font-mono">{c.roundCostEth} ETH</span>
        </div>
        <ul class="text-sm list-disc list-inside m-0 space-y-1">
          <li>{c.ownTopUpExplainer}</li>
          <li>{c.contingentExplainer}</li>
        </ul>
        <div class="alert alert-warning text-sm">
          <span>{c.winningNotEnoughWarning}</span>
        </div>
        <p class="text-sm text-base-content/70 m-0">{c.tieAppealNote}</p>
      </div>
    </div>
  );
}
