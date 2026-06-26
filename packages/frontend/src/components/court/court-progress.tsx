// Shared, read-only court view — the per-round verdict list + evidence trail.
//
// Extracted from `dispute-row-actions.tsx` (M24.4) so both the live dispute path
// (`DisputeRowActions`) and the terminal-outcome path (`DisputeHistory`) render
// the identical round/evidence view. Pure presentation over a `CourtState` plus
// a lazy, escrow-scoped evidence read — no `useDisputeFlow`, no write-gating.

import { useEffect, useState } from "preact/hooks";
import type { PublicClient } from "viem";

import {
  ESCROW_STATUS,
  readDisputeEvidence,
  type CourtState,
  type DisputeEvidenceEntry,
} from "@/lib/purchase";

import { safeHttpUrl } from "@/lib/url";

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
export function EvidenceList({ escrowId }: { escrowId: bigint }) {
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
    <div class="mt-1 flex flex-col gap-1 border-t border-semi-light pt-4">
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
            <li key={i} class="border-l-2 border-light pl-2">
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

/** The round-by-round court summary for one escrow: current round + dispute id,
 *  live participation (while voting), the decrypted per-round ruling history, an
 *  appeal-window countdown (while one is open), and the evidence trail. Pure over
 *  `court`; `now` drives the countdown. Shared by the live path
 *  (`DisputeRowActions`) and the terminal path (`DisputeHistory`). */
export function CourtProgress({ court, now }: { court: CourtState; now: number }) {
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
          {court.votedThisRound} of 3 jurors have voted — votes are encrypted until the round
          closes.
        </p>
      )}
      {inVoting && court.voteDeadline > 0 && (
        <p class="m-0 text-base-content/70">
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
              Appeal window:{" "}
              <span class="font-bold">{formatWindow(court.retrialDeadline - now)}</span> left
            </>
          ) : court.status === ESCROW_STATUS.AwaitingRetrial ? (
            "Appeal window closed — the 50/50 split can now be applied."
          ) : (
            "Appeal window closed — the verdict can now be finalized."
          )}
        </p>
      )}
      <EvidenceList escrowId={court.escrowId} />
    </div>
  );
}
