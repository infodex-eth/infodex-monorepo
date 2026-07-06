// Shared, read-only court view — the per-round verdict list + evidence trail.
//
// Extracted from `dispute-row-actions.tsx` (M24.4) so both the live dispute path
// (`DisputeRowActions`) and the terminal-outcome path (`DisputeHistory`) render
// the identical round/evidence view. Pure presentation over a `CourtState` plus
// a lazy, escrow-scoped evidence read — no `useDisputeFlow`, no write-gating.

import { useEffect, useState } from "preact/hooks";
import type { PublicClient } from "viem";

import {
  canStillAppeal,
  ESCROW_STATUS,
  readDisputeEvidence,
  type CourtState,
  type DisputeEvidenceEntry,
} from "@/lib/purchase";

import { parseArweaveId } from "@/lib/arweave/fetch";
import { isPermawebUrl, PRIMARY_ARWEAVE_GATEWAY, TURBO_GATEWAY } from "@/lib/arweave/gateways";

import { useViem } from "@/components/providers/viem-provider";
import { useChain } from "@/components/providers/chain-provider";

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

/** Render an attacker-controlled evidence URI. Court evidence is Arweave-only, so
 *  we linkify ONLY a permaweb URI (`arweave.net` / `turbo-gateway.com` / `ar://`)
 *  — anything else (now reachable only via a direct contract call, since the
 *  paste inputs gate to Arweave) renders as inert, escaped text, so a
 *  `javascript:`/`data:`/arbitrary URI can never become a live `<a href>`.
 *
 *  For a permaweb URI we emit TWO same-id links: the canonical
 *  `arweave.net/<id>` (permanent, but 404s until the bundle propagates) AND a
 *  `turbo-gateway.com/raw/<id>` instant link (resolves within seconds of upload),
 *  plus an untrusted-attachment warning — it opens off-site (cross-origin, so it
 *  can't XSS the app; the residual risk is malware/phishing on click). */
function EvidenceLink({ uri, label }: { uri: string; label?: string }) {
  const id = isPermawebUrl(uri) ? parseArweaveId(uri) : "";
  if (!id) {
    return <small class="break-all">{uri}</small>;
  }
  return (
    <div class="flex flex-col gap-0.5">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5">
        <a
          href={`${PRIMARY_ARWEAVE_GATEWAY}/${id}`}
          target="_blank"
          rel="noreferrer noopener"
          class="link link-info text-sm break-all"
        >
          {label ?? "View artifact (Arweave)"}
        </a>
        <a
          href={`${TURBO_GATEWAY}/raw/${id}`}
          target="_blank"
          rel="noreferrer noopener"
          class="link link-secondary text-sm break-all"
        >
          via Turbo - available immediately after upload
        </a>
      </div>
      <span class="text-sm text-base-content/75">
        Party-submitted attachment - opens off-site in a new tab. Don't trust it blindly.
      </span>
    </div>
  );
}

/** The escrow's ERC-1497 evidence trail (the at-raise claim + any later
 *  submissions). Owns its own loading/empty/error state via a lazy
 *  `readDisputeEvidence` — a BOUNDED, escrow-scoped log scan + Arweave fetch kept
 *  out of `readCourtState`'s getter path. Shared buyer + publisher surface.
 *  `refreshNonce` (the account tabs' Refresh button) is in the fetch effect's
 *  deps so a refresh re-runs the scan and surfaces evidence the counterparty
 *  submitted after mount — `client`/`chainId`/`escrowId` are all stable across one. */
export function EvidenceList({
  escrowId,
  refreshNonce,
}: {
  escrowId: bigint;
  refreshNonce?: number;
}) {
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
  }, [client, chain.id, escrowId, refreshNonce]);

  return (
    <div class="flex flex-col gap-1">
      <div>
        <h6>Evidence submitted</h6>
        {state.kind === "loading" && (
          <span
            class="loading loading-dots loading-xs align-middle"
            aria-label="loading evidence"
          />
        )}
      </div>
      {state.kind === "error" && (
        <p class="m-0 text-base-content/60">Couldn't load evidence — try refreshing.</p>
      )}
      {state.kind === "ready" && state.entries.length === 0 && (
        <p class="m-0 text-base-content/60">No evidence submitted yet.</p>
      )}
      {state.kind === "ready" && state.entries.length > 0 && (
        <ul class="m-0 flex flex-col list-none p-0">
          {state.entries.map((e, i) => (
            <li key={i}>
	      <blockquote class="not-italic">
                {e.evidence ? (
                  <>
                    {e.evidence.description && (
                      <p class="m-0 whitespace-pre-wrap break-words">
                        <i>{e.evidence.description}</i>
                      </p>
                    )}
                    {e.evidence.name && <div class="font-medium">{e.evidence.name}</div>}
                    {e.evidence.fileURI && (
                      <EvidenceLink uri={e.evidence.fileURI} label="View attached artifact" />
                    )}
                  </>
                ) : (
                  <EvidenceLink uri={e.evidenceURI} />
                )}
	      </blockquote>
              <cite class="font-mono mb-0">- {shortAddr(e.party)}</cite>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The round-by-round court summary for one escrow: current round + dispute id,
 *  live participation (while voting), the decrypted per-round ruling history, an
 *  appeal-window countdown (while one is open), and the evidence trail. Pure over
 *  `court`; `now` drives the countdown. Shared by the live path
 *  (`DisputeRowActions`) and the terminal path (`DisputeHistory`).
 *  `refreshNonce` is forwarded to `EvidenceList` so a live-path Refresh re-reads
 *  the evidence trail; the terminal path omits it (resolved evidence is immutable). */
export function CourtProgress({
  court,
  now,
  refreshNonce,
}: {
  court: CourtState;
  now: number;
  refreshNonce?: number;
}) {
  const appealWindowOpen = now <= court.retrialDeadline;
  const inVoting = court.status === ESCROW_STATUS.InDispute;
  const hasWindow =
    court.status === ESCROW_STATUS.AwaitingFinalization ||
    court.status === ESCROW_STATUS.AwaitingRetrial;
  // A window can be open while NO appeal is possible: after the terminal round
  // (appealRound 2) the verdict is final and the open window is just a
  // finalization wait, not an appeal window. Mirror availableAction's
  // `canStillAppeal` so the window copy and the appeal button can't drift.
  const appealPossible = canStillAppeal(court.appealRound);
  const isTie = court.status === ESCROW_STATUS.AwaitingRetrial;
  // A no-majority (tie) round resolves ROUND-AWARE once its window closes:
  // round 0 is owned by `triggerDefaultFinalization` (defaults to the
  // publisher — the buyer's free tie-appeal was the only path to a retrial),
  // rounds 1|2 route to `executeAppealFallback` (50/50 split). Mirror
  // availableAction's AwaitingRetrial branch so the copy and the offered
  // button can't drift (that drift mislabeled a round-0 default as "50/50").
  const tieDefaultsToPublisher = isTie && court.appealRound === 0;

  return (
    <div class="bg-base-200 rounded-box p-3 text-sm flex flex-col gap-1">
      <div class="flex items-center justify-between mb-1">
        <h6>Court · round {court.appealRound + 1}</h6>
        {court.disputeId !== null && <small>dispute #{court.disputeId.toString()}</small>}
      </div>

      {inVoting && (
        <p class="p-0">
          {court.votedThisRound} of 3 jurors have voted — votes are encrypted until the round
          closes.
        </p>
      )}

      {inVoting && court.voteDeadline > 0 && (
        <p class="p-0">
          {now < court.voteDeadline ? (
            <>
              Voting window: <span class="font-bold">{formatWindow(court.voteDeadline - now)}</span>{" "}
              left
            </>
          ) : (
            "Voting window closed — anyone can finalize this round."
          )}
        </p>
      )}

      {hasWindow &&
        (appealWindowOpen ? (
          appealPossible ? (
            <>
              <p class="p-0">
                Appeal window:{" "}
                <span class="font-bold">{formatWindow(court.retrialDeadline - now)}</span> left
              </p>
              {isTie && (
                <p class="p-0 text-base-content/60">
                  If it closes with no appeal,{" "}
                  {tieDefaultsToPublisher
                    ? "the dispute defaults to the publisher"
                    : "the price splits 50/50"}
                  .
                </p>
              )}
            </>
          ) : (
            <>
              <p class="p-0">
                Final verdict — settles when this window closes (
                <span class="font-bold">{formatWindow(court.retrialDeadline - now)}</span>). No
                further appeal is possible (2 appeals max).
              </p>
              <p class="p-0 text-base-content/60">
                Once it closes, anyone can finalize{" "}
                {isTie
                  ? tieDefaultsToPublisher
                    ? "the default (publisher wins)"
                    : "the 50/50 split"
                  : "the verdict"}
                ;{" "}
                {isTie && !tieDefaultsToPublisher
                  ? "both parties then withdraw their share"
                  : "the winner then withdraws"}
                .
              </p>
            </>
          )
        ) : isTie ? (
          <p class="p-0">
            {tieDefaultsToPublisher
              ? "Appeal window closed — no appeal was filed, so the dispute defaults to the publisher."
              : "Appeal window closed — the 50/50 split can now be applied."}
          </p>
        ) : (
          <p class="p-0">Appeal window closed — the verdict can now be finalized.</p>
        ))}

      {court.rulingHistory.length > 0 && (
        <>
          <p class="p-0">History:</p>
          <ul class="m-0">
            {court.rulingHistory.map((r) => (
              <li key={r.round}>
                Round {r.round + 1}: {rulingLabel(r.ruling)}
              </li>
            ))}
          </ul>
        </>
      )}

      <hr />

      <EvidenceList escrowId={court.escrowId} refreshNonce={refreshNonce} />
    </div>
  );
}
