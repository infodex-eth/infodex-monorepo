// Dispute actions + court progress for one purchased row (B3).
//
// Mounted by the Purchased-tab row (`purchased-listings-section.tsx`) whenever a
// purchase is disputable or in/past a dispute. Drives the whole buyer court
// lifecycle through `useDisputeFlow`: it renders the single primary CTA the
// `availableAction` guard allows (so the UI never offers a reverting action),
// an always-available "Submit evidence" while a dispute is live, the
// court-progress summary (participation, ruling history, appeal countdown), and
// the raise / appeal / evidence modals.

import { useEffect, useState } from "preact/hooks";
import type { PublicClient } from "viem";

import { BusyButton } from "@/components/ui";
import {
  availableAction,
  canSubmitEvidence,
  disputeOutcomeLabel,
  ESCROW_STATUS,
  readDisputeEvidence,
  useDisputeFlow,
  type CourtState,
  type DisputeEvidenceEntry,
  type MyPurchaseRow,
} from "@/lib/purchase";

import { safeHttpUrl } from "@/lib/url";

import { SecurityLimitations } from "@/components/disclosure/security-limitations";
import { useViem } from "@/components/providers/viem-provider";
import { useChain } from "@/components/providers/chain-provider";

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

function shortAddr(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

/** Render an evidence URI as a clickable link ONLY when it is a safe http(s)
 *  URL; otherwise show the raw URI as inert, escaped text. Evidence URIs are
 *  attacker-controlled (a disputant pastes `evidenceURI`, or `fileURI` comes
 *  from raw-cast Arweave JSON), so a `javascript:`/`data:` URI must never become
 *  a live `<a href>` a juror or counterparty can click. Preact escapes the JSX
 *  text child, so showing the raw URI is safe. */
function EvidenceLink({ uri, label }: { uri: string; label?: string }) {
  const href = safeHttpUrl(uri);
  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        class="link link-info text-sm break-all"
      >
        {label ?? uri}
      </a>
    );
  }
  return <span class="text-sm text-base-content/60 break-all">{uri}</span>;
}

/** The escrow's ERC-1497 evidence trail (the at-raise claim + any later
 *  submissions). Owns its own loading/empty/error state via a lazy
 *  `readDisputeEvidence` — a BOUNDED, escrow-scoped log scan + Arweave fetch kept
 *  out of `readCourtState`'s getter path. Shared buyer + publisher surface. */
function EvidenceList({ escrowId }: { escrowId: bigint }) {
  const client = useViem();
  const { chain } = useChain();
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "error" }
    | { kind: "ready"; entries: readonly DisputeEvidenceEntry[] }
  >({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    (async () => {
      try {
        const entries = await readDisputeEvidence(escrowId, {
          publicClient: client as unknown as PublicClient,
          chainId: chain.id,
        });
        if (!cancelled) setState({ kind: "ready", entries });
      } catch {
        if (!cancelled) setState({ kind: "error" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, chain.id, escrowId]);

  return (
    <div class="mt-1 flex flex-col gap-1 border-t border-base-300 pt-1">
      <span class="font-semibold">
        Evidence submitted
        {state.kind === "loading" && (
          <span
            class="loading loading-dots loading-xs ml-2 align-middle"
            aria-label="loading evidence"
          />
        )}
      </span>
      {state.kind === "error" && (
        <p class="m-0 text-base-content/60">Couldn't load evidence — try refreshing.</p>
      )}
      {state.kind === "ready" && state.entries.length === 0 && (
        <p class="m-0 text-base-content/60">No evidence submitted yet.</p>
      )}
      {state.kind === "ready" && state.entries.length > 0 && (
        <ul class="m-0 flex flex-col gap-2 list-none p-0">
          {state.entries.map((e, i) => (
            <li key={i} class="border-l-2 border-base-300 pl-2">
              <div class="text-sm text-base-content/50 font-mono">{shortAddr(e.party)}</div>
              {e.evidence ? (
                <>
                  {e.evidence.name && <div class="font-medium">{e.evidence.name}</div>}
                  {e.evidence.description && (
                    <p class="m-0 text-base-content/70 whitespace-pre-wrap break-words">
                      {e.evidence.description}
                    </p>
                  )}
                  {e.evidence.fileURI && (
                    <EvidenceLink uri={e.evidence.fileURI} label="View attached artifact" />
                  )}
                </>
              ) : (
                <EvidenceLink uri={e.evidenceURI} />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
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
          <span class="text-sm text-base-content/50">dispute #{court.disputeId.toString()}</span>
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
      <EvidenceList escrowId={court.escrowId} />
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
          <button type="button" class="btn btn-ghost btn-sm" onClick={flow.retry}>
            Dismiss
          </button>
        </div>
      )}

      {flow.ready ? (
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
              class="btn btn-neutral btn-sm"
              onClick={() => setModal("evidence")}
              disabled={inFlight}
            >
              Submit evidence
            </button>
          )}
        </div>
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
