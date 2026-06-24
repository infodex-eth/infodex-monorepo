// Appeal modal (B3). Hosts the authoritative appeal-economics copy
// (`AppealCtaPanel`) for a majority-loser appeal, or the free-tie note for a
// no-majority appeal. The appeal routes through the buyer's BurnerProxy
// (`ensureBurnerStack` + executeBatch in the hook) — the progress of that
// onboarding + the stake popup is surfaced via `phaseLabel`.

import { formatEther } from "viem";

import { BusyButton, Tooltip } from "@/components/ui";

import { AppealCtaPanel, type AppellantSide } from "./appeal-cta-panel";

export interface AppealModalProps {
  /** No-majority (tie) appeal — buyer-only, free. Otherwise majority-loser. */
  readonly isTie: boolean;
  /** Which losing party is appealing — drives the CTA copy ("Appeal as buyer /
   *  publisher" + opponent labels). Tie appeals are buyer-only. */
  readonly appellantSide: AppellantSide;
  readonly snapshotCourtCostWei: bigint;
  /** 0 = first appeal (round 1, 2×), 1 = second appeal (round 2, 4×). */
  readonly currentRound: 0 | 1;
  readonly appealCostWei: bigint;
  readonly busy: boolean;
  readonly phaseLabel?: string | null;
  readonly error?: string | null;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}

export function AppealModal({
  isTie,
  appellantSide,
  snapshotCourtCostWei,
  currentRound,
  appealCostWei,
  busy,
  phaseLabel,
  error,
  onConfirm,
  onClose,
}: AppealModalProps) {
  return (
    <div class="modal modal-open">
      <div class="modal-box max-w-xl">
        <h3 class="font-bold text-lg m-0">{isTie ? "Appeal the tie" : "Appeal the verdict"}</h3>
        {isTie ? (
          <div class="alert alert-info text-sm mt-3">
            <span>
              This round reached no majority. As the buyer you can re-open it for a fresh vote at no
              extra stake — your prior court cost carries over. A second no-majority routes to a
              50/50 split.
            </span>
          </div>
        ) : (
          <>
            <p class="text-sm text-base-content/80 mt-2">
              You lost this round. Appealing re-polls the court for another round. Appeals route
              through your burner proxy — if this is your first one, you'll confirm a quick one-time
              setup before the stake.
            </p>
            <AppealCtaPanel
              snapshotCourtCostWei={snapshotCourtCostWei}
              appellantSide={appellantSide}
              currentRound={currentRound}
            />
            <div class="text-sm flex items-baseline gap-2 mt-2">
              <span class="font-semibold inline-flex items-center gap-1">
                You stake now:
                <Tooltip tip="The stake to appeal this round. Majority-loser appeals scale to 2× then 4× the court cost; a no-majority appeal is free for the buyer." />
              </span>
              <span class="font-mono">{formatEther(appealCostWei)} ETH</span>
            </div>
          </>
        )}
        {busy && phaseLabel && (
          <div class="alert alert-info text-sm mt-3">
            <span>
              <span class="loading loading-spinner loading-xs mr-2" />
              {phaseLabel}
            </span>
          </div>
        )}
        {error && (
          <div class="alert alert-error text-sm mt-2">
            <span>{error}</span>
          </div>
        )}
        <div class="modal-action">
          <button type="button" class="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <BusyButton busy={busy} class="btn-warning" onClick={onConfirm}>
            {busy ? "Filing…" : isTie ? "Appeal (free)" : "Appeal"}
          </BusyButton>
        </div>
      </div>
      <div class="modal-backdrop" onClick={busy ? undefined : onClose} />
    </div>
  );
}
