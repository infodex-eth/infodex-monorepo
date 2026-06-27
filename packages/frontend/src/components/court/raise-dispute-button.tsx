// "Raise dispute" CTA for the buy panel's content-received step (Item 1).
//
// At the moment the buyer decides "approve vs. dispute" (the `received` phase of
// `usePurchaseFlow`), this surfaces the dispute path next to "Approve & release"
// — the same action otherwise reachable only from the Purchased tab. A dedicated
// child is required because `renderAction()` in `buy-panel.tsx` is a plain
// function, so `useDisputeFlow` can't be hooked inside its switch (Rules of
// Hooks). Pared-down sibling of `dispute-row-actions.tsx`: one `useDisputeFlow`,
// the `availableAction === "raise"` gate (so it never offers a reverting raise),
// and the shared `RaiseDisputeModal`. Renders nothing off-Sepolia / when
// disconnected — the panel already shows a single not-ready notice up top, so we
// don't duplicate it here.

import { useState } from "preact/hooks";

import { availableAction, useDisputeFlow } from "@/lib/purchase";

import { RaiseDisputeModal } from "./raise-dispute-modal";

export function RaiseDisputeButton({
  escrowId,
  snapshotCourtCostWei,
  snapshotDeterrenceWei,
}: {
  escrowId: bigint;
  snapshotCourtCostWei: bigint;
  snapshotDeterrenceWei: bigint;
}) {
  const flow = useDisputeFlow({ escrowId, snapshotCourtCostWei, snapshotDeterrenceWei });
  const [modal, setModal] = useState(false);

  const { phase, court, isBuyer, isSeller } = flow;
  const phaseError = phase.kind === "error" ? phase.message : null;

  // Hide entirely when we can't (or shouldn't) offer a raise: off-Sepolia /
  // disconnected (the panel already shows one not-ready notice), or before the
  // escrow's court state has loaded.
  if (!flow.ready || !court) return null;

  // Only offer the raise the contract would accept (buyer, decision window
  // open). `nowSec` is computed locally — a show/hide gate needs no precision.
  const nowSec = Math.floor(Date.now() / 1000);
  const action = availableAction({
    status: court.status,
    appealRound: court.appealRound,
    currentRuling: court.currentRuling,
    nowSec,
    disputeDeadline: court.disputeDeadline,
    retrialDeadline: court.retrialDeadline,
    voteDeadline: court.voteDeadline,
    votedThisRound: court.votedThisRound,
    isBuyer,
    isSeller,
  });
  if (action !== "raise") return null;

  const inFlight = phase.kind !== "ready" && phase.kind !== "error";
  // Raise uploads evidence (burner-onboard → upload) before the wallet popup, so
  // busy spans onboarding/uploading/raising — mirrors `dispute-row-actions.tsx`.
  const raiseBusy =
    phase.kind === "onboarding" || phase.kind === "uploading" || phase.kind === "raising";
  const inFlightLabel = "label" in phase ? phase.label : null;

  const closeModal = () => {
    // Dismissing after a failure re-reads court state (clears the error phase)
    // so a stale-state action isn't re-offered — same as the Purchased tab.
    if (phaseError) flow.retry();
    setModal(false);
  };

  return (
    <>
      <button
        type="button"
        class="btn btn-error btn-sm self-start"
        onClick={() => setModal(true)}
        disabled={inFlight}
      >
        Raise dispute
      </button>

      {modal && (
        <RaiseDisputeModal
          snapshotCourtCostWei={snapshotCourtCostWei}
          snapshotDeterrenceWei={snapshotDeterrenceWei}
          busy={raiseBusy}
          phaseLabel={inFlightLabel}
          error={phaseError}
          onConfirm={async (input) => {
            if (await flow.raise(input)) setModal(false);
          }}
          onClose={closeModal}
        />
      )}
    </>
  );
}
