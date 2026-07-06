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

import { BusyButton } from "@/components/ui";
import {
  availableAction,
  canSubmitEvidence,
  disputeOutcomeLabel,
  ESCROW_STATUS,
  isAbandonment,
  useDisputeFlow,
  type MyPurchaseRow,
} from "@/lib/purchase";

import { SecurityLimitations } from "@/components/disclosure/security-limitations";

import { AppealModal } from "./appeal-modal";
import { ClaimSettlement } from "./claim-settlement";
import { CourtProgress } from "./court-progress";
import { RaiseDisputeModal } from "./raise-dispute-modal";
import { SubmitEvidenceModal } from "./submit-evidence-modal";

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
    return <p class="text-sm text-base-content/50 m-0">Loading dispute status…</p>;
  }

  const action = availableAction({
    status: court.status,
    appealRound: court.appealRound,
    currentRuling: court.currentRuling,
    nowSec: now,
    disputeDeadline: court.disputeDeadline,
    retrialDeadline: court.retrialDeadline,
    voteDeadline: court.voteDeadline,
    votedThisRound: court.votedThisRound,
    isBuyer,
    isSeller,
  });

  const inFlight = phase.kind !== "ready" && phase.kind !== "error";
  const finalizing = phase.kind === "finalizing";
  // Raise can now upload evidence (burner-onboard → upload) before the wallet
  // popup, so its busy-state spans onboarding/uploading/raising — not just raising.
  const raiseBusy =
    phase.kind === "onboarding" || phase.kind === "uploading" || phase.kind === "raising";
  const evidenceBusy =
    phase.kind === "onboarding" ||
    phase.kind === "uploading" ||
    phase.kind === "submittingEvidence";
  const appealBusy = phase.kind === "onboarding" || phase.kind === "appealing";
  const inFlightLabel =
    "label" in phase
      ? phase.label
      : phase.kind === "submittingEvidence"
        ? "Submitting evidence…"
        : null;

  // The full CourtState is fetched here, so the abandonment discriminator is
  // accurate — a buyer-abandoned round-0 default reads "Publisher won by
  // default…" instead of a contested "publisher won".
  const outcome = disputeOutcomeLabel(court.status, court.isFallback, isBuyer, isAbandonment(court));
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
      {court.disputeId !== null && <CourtProgress court={court} now={now} refreshNonce={refreshNonce} />}

      {outcome && (
        <>
          <div class="alert alert-info text-sm py-2">
            <span>{outcome}</span>
          </div>
          <ClaimSettlement />
        </>
      )}

      {phaseError && (
        <div class="alert alert-error text-sm py-2">
          <span>{phaseError}</span>
          <button type="button" class="btn btn-ghost btn-sm" onClick={flow.retry}>
            Dismiss
          </button>
        </div>
      )}

      {flow.ready ? (
        <>
        <div class="flex flex-wrap items-center gap-2">
          {action === "raise" && row.listing && (
            <button
              type="button"
              class="btn btn-error btn-sm"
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
              class="btn btn-warning btn-sm"
              onClick={() => setModal("appeal")}
              disabled={inFlight}
            >
              Appeal (free)
            </button>
          )}
          {action === "finalize" && (
            <BusyButton
              busy={finalizing}
              disabled={inFlight}
              class="btn-primary btn-sm"
              onClick={() => void flow.finalizeTerminator("finalize")}
            >
              {finalizing ? "Finalizing…" : "Finalize"}
            </BusyButton>
          )}
          {action === "fallback" && (
            <BusyButton
              busy={finalizing}
              disabled={inFlight}
              class="btn-primary btn-sm"
              onClick={() => void flow.finalizeTerminator("fallback")}
            >
              {finalizing ? "Settling…" : "Settle 50/50"}
            </BusyButton>
          )}
          {action === "triggerDefault" && (
            <BusyButton
              busy={finalizing}
              disabled={inFlight}
              class="btn-primary btn-sm"
              onClick={() => void flow.finalizeTerminator("triggerDefault")}
            >
              {finalizing ? "Finalizing…" : "Finalize (default)"}
            </BusyButton>
          )}
          {/* M1 — seller claims a lapsed-window sale. The shipped FundingSplit →
              withdrawFromEscrow leg then drains the proceeds (no payout work). */}
          {action === "claimPassedDeadline" && (
            <BusyButton
              busy={finalizing}
              disabled={inFlight}
              class="btn-primary btn-sm"
              onClick={() => void flow.finalizeTerminator("claimPassedDeadline")}
            >
              {finalizing ? "Claiming…" : "Claim payment"}
            </BusyButton>
          )}
          {/* M2 — either party realizes the court verdict (requestFinalize →
              publicDecrypt → finalize). FHE/relayer-gated to Sepolia via
              `flow.ready` (= `featuresFor(chainId).fheWritesEnabled`). */}
          {action === "finalizeRuling" && (
            <BusyButton
              busy={finalizing}
              disabled={inFlight}
              class="btn-primary btn-sm"
              onClick={() => void flow.finalizeTerminator("finalizeRuling")}
            >
              {finalizing ? "Finalizing…" : "Finalize ruling"}
            </BusyButton>
          )}
          {showEvidence && (
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              onClick={() => setModal("evidence")}
              disabled={inFlight}
            >
              Submit evidence
            </button>
          )}
        </div>
        {/* M-LOCK2 — surface the relayer liveness dependency + retry affordance
            proactively (not only on error). Finalizing reveals the verdict via
            Zama's decryption relayer and is permissionless, so an outage is a
            transient "retry later", never a stuck escrow. */}
        {action === "finalizeRuling" && (
          <p class="text-sm text-base-content/60 m-0">
            Finalizing reveals the verdict through Zama's decryption relayer. It's permissionless —
            anyone (including a keeper) can drive it — so if the relayer is briefly unavailable, just
            retry; your funds stay in escrow until it settles.
          </p>
        )}
        </>
      ) : (
        flow.notReadyReason && <p class="text-sm text-base-content/60 m-0">{flow.notReadyReason}</p>
      )}

      <SecurityLimitations />

      {modal === "raise" && row.listing && (
        <RaiseDisputeModal
          snapshotCourtCostWei={row.listing.snapshotCourtCostWei}
          snapshotDeterrenceWei={row.listing.snapshotDeterrenceWei}
          busy={raiseBusy}
          phaseLabel={inFlightLabel}
          error={phaseError}
          onConfirm={async (input) => {
            if (await flow.raise(input)) setModal(null);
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
