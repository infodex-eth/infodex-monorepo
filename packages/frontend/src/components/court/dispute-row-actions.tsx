// Dispute actions + court progress for one purchased row (B3).
//
// Mounted by the Purchased-tab row (`purchased-listings-section.tsx`) whenever a
// purchase is disputable or in/past a dispute. Drives the whole buyer court
// lifecycle through `useDisputeFlow`: it renders the single primary CTA the
// `availableAction` guard allows (so the UI never offers a reverting action),
// an always-available "Submit evidence" while a dispute is live, the
// court-progress summary (participation, ruling history, appeal countdown), and
// the raise / appeal / evidence modals.

import { useState } from "preact/hooks";

import {
  availableAction,
  canSubmitEvidence,
  disputeOutcomeLabel,
  ESCROW_STATUS,
  useDisputeFlow,
  type CourtState,
  type MyPurchaseRow,
} from "@/lib/purchase";

import { SecurityLimitations } from "@/components/disclosure/security-limitations";

import { AppealModal } from "./appeal-modal";
import { RaiseDisputeModal } from "./raise-dispute-modal";
import { SubmitEvidenceModal } from "./submit-evidence-modal";

function rulingLabel(ruling: number): string {
  return ruling === 2 ? "Buyer wins (refund)" : ruling === 1 ? "Seller wins" : "No majority";
}

function formatWindow(secondsLeft: number): string {
  if (secondsLeft <= 0) return "closed";
  const h = Math.floor(secondsLeft / 3600);
  const m = Math.floor((secondsLeft % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function CourtProgress({ court, now }: { court: CourtState; now: number }) {
  const appealWindowOpen = now <= court.retrialDeadline;
  const inVoting = court.status === ESCROW_STATUS.InDispute;
  const hasWindow =
    court.status === ESCROW_STATUS.AwaitingFinalization ||
    court.status === ESCROW_STATUS.AwaitingRetrial;

  return (
    <div class="bg-base-200 rounded-box p-3 text-sm flex flex-col gap-1">
      <div class="flex items-center justify-between">
        <span class="font-semibold">Court · round {court.appealRound + 1}</span>
        {court.disputeId !== null && (
          <span class="text-xs text-base-content/50">dispute #{court.disputeId.toString()}</span>
        )}
      </div>
      {inVoting && (
        <p class="m-0 text-base-content/70">
          {court.votedThisRound} of 3 jurors have voted — votes are encrypted until the round closes.
        </p>
      )}
      {court.rulingHistory.length > 0 && (
        <ul class="m-0 list-disc list-inside">
          {court.rulingHistory.map((r) => (
            <li key={r.round}>
              Round {r.round + 1}: {rulingLabel(r.ruling)}
            </li>
          ))}
        </ul>
      )}
      {hasWindow && (
        <p class="m-0 text-base-content/70">
          {appealWindowOpen ? (
            <>
              Appeal window: <span class="font-bold">{formatWindow(court.retrialDeadline - now)}</span>{" "}
              left
            </>
          ) : (
            "Appeal window closed."
          )}
        </p>
      )}
    </div>
  );
}

export function DisputeRowActions({
  row,
  now,
  refreshNonce,
}: {
  row: MyPurchaseRow;
  now: number;
  refreshNonce: number;
}) {
  const flow = useDisputeFlow({
    escrowId: row.escrowId,
    snapshotCourtCostWei: row.listing?.snapshotCourtCostWei,
    snapshotDeterrenceWei: row.listing?.snapshotDeterrenceWei,
    refreshNonce,
  });
  const [modal, setModal] = useState<null | "raise" | "appeal" | "evidence">(null);

  const { phase, court, isBuyer, isSeller } = flow;
  const phaseError = phase.kind === "error" ? phase.message : null;

  if (!court) {
    return <p class="text-xs text-base-content/50 m-0">Loading dispute status…</p>;
  }

  const action = availableAction({
    status: court.status,
    appealRound: court.appealRound,
    currentRuling: court.currentRuling,
    nowSec: now,
    disputeDeadline: court.disputeDeadline,
    retrialDeadline: court.retrialDeadline,
    isBuyer,
    isSeller,
  });

  const inFlight = phase.kind !== "ready" && phase.kind !== "error";
  const finalizing = phase.kind === "finalizing";
  const raising = phase.kind === "raising";
  const evidenceBusy =
    phase.kind === "onboarding" || phase.kind === "uploading" || phase.kind === "submittingEvidence";
  const appealBusy = phase.kind === "onboarding" || phase.kind === "appealing";
  const inFlightLabel =
    "label" in phase
      ? phase.label
      : phase.kind === "submittingEvidence"
        ? "Submitting evidence…"
        : null;

  const outcome = disputeOutcomeLabel(court.status, court.isFallback, isBuyer);
  const showEvidence = canSubmitEvidence(court.status);
  const isTie = court.status === ESCROW_STATUS.AwaitingRetrial;
  // The appeal panel needs the per-round base cost; derive it from `appealCost`
  // when the listing read failed.
  const snapshotCourtCostWei =
    row.listing?.snapshotCourtCostWei ?? court.appealCostWei >> BigInt(court.appealRound + 1);
  const appealRound01: 0 | 1 = court.appealRound >= 1 ? 1 : 0;

  const closeModal = () => {
    if (phaseError) flow.retry();
    setModal(null);
  };

  return (
    <div class="flex flex-col gap-2">
      {court.disputeId !== null && <CourtProgress court={court} now={now} />}

      {outcome && (
        <div class="alert alert-info text-sm py-2">
          <span>{outcome}</span>
        </div>
      )}

      {phaseError && (
        <div class="alert alert-error text-sm py-2">
          <span>{phaseError}</span>
          <button type="button" class="btn btn-ghost btn-xs" onClick={flow.retry}>
            Dismiss
          </button>
        </div>
      )}

      {flow.ready ? (
        <div class="flex flex-wrap items-center gap-2">
          {action === "raise" && row.listing && (
            <button
              type="button"
              class="btn btn-error btn-outline btn-sm"
              onClick={() => setModal("raise")}
              disabled={inFlight}
            >
              Raise dispute
            </button>
          )}
          {action === "appealLoser" && (
            <button
              type="button"
              class="btn btn-warning btn-sm"
              onClick={() => setModal("appeal")}
              disabled={inFlight}
            >
              Appeal verdict
            </button>
          )}
          {action === "appealTieBuyer" && (
            <button
              type="button"
              class="btn btn-warning btn-outline btn-sm"
              onClick={() => setModal("appeal")}
              disabled={inFlight}
            >
              Appeal (free)
            </button>
          )}
          {action === "finalize" && (
            <button
              type="button"
              class="btn btn-primary btn-sm"
              onClick={() => void flow.finalizeTerminator("finalize")}
              disabled={inFlight}
            >
              {finalizing ? (
                <>
                  <span class="loading loading-spinner loading-xs" />
                  Finalizing…
                </>
              ) : (
                "Finalize"
              )}
            </button>
          )}
          {action === "fallback" && (
            <button
              type="button"
              class="btn btn-primary btn-sm"
              onClick={() => void flow.finalizeTerminator("fallback")}
              disabled={inFlight}
            >
              {finalizing ? (
                <>
                  <span class="loading loading-spinner loading-xs" />
                  Settling…
                </>
              ) : (
                "Settle 50/50"
              )}
            </button>
          )}
          {action === "triggerDefault" && (
            <button
              type="button"
              class="btn btn-primary btn-sm"
              onClick={() => void flow.finalizeTerminator("triggerDefault")}
              disabled={inFlight}
            >
              {finalizing ? (
                <>
                  <span class="loading loading-spinner loading-xs" />
                  Finalizing…
                </>
              ) : (
                "Finalize (default)"
              )}
            </button>
          )}
          {showEvidence && (
            <button
              type="button"
              class="btn btn-outline btn-sm"
              onClick={() => setModal("evidence")}
              disabled={inFlight}
            >
              Submit evidence
            </button>
          )}
        </div>
      ) : (
        flow.notReadyReason && <p class="text-xs text-base-content/60 m-0">{flow.notReadyReason}</p>
      )}

      <SecurityLimitations />

      {modal === "raise" && row.listing && (
        <RaiseDisputeModal
          snapshotCourtCostWei={row.listing.snapshotCourtCostWei}
          snapshotDeterrenceWei={row.listing.snapshotDeterrenceWei}
          busy={raising}
          error={phaseError}
          onConfirm={async () => {
            if (await flow.raise()) setModal(null);
          }}
          onClose={closeModal}
        />
      )}

      {modal === "appeal" && (
        <AppealModal
          isTie={isTie}
          appellantSide={isSeller ? "publisher" : "buyer"}
          snapshotCourtCostWei={snapshotCourtCostWei}
          currentRound={appealRound01}
          appealCostWei={court.appealCostWei}
          busy={appealBusy}
          phaseLabel={inFlightLabel}
          error={phaseError}
          onConfirm={async () => {
            if (await flow.appeal()) setModal(null);
          }}
          onClose={closeModal}
        />
      )}

      {modal === "evidence" && (
        <SubmitEvidenceModal
          busy={evidenceBusy}
          phaseLabel={inFlightLabel}
          error={phaseError}
          onSubmit={async (input) => {
            if (await flow.submitEvidence(input)) setModal(null);
          }}
          onClose={closeModal}
        />
      )}
    </div>
  );
}
