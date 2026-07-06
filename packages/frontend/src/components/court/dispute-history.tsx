// Terminal dispute outcome + round/evidence history for one resolved escrow (M24.4).
//
// Mounted by both account surfaces (`purchased-listings-section.tsx` buyer,
// `my-listings-section.tsx` publisher) for escrows whose dispute has settled
// (`isResolvedDispute`). The live-dispute path (`DisputeRowActions`) is unchanged;
// this is the read-only counterpart for terminal `DisputeEnded*` escrows, which
// that path deliberately unmounts.
//
// Collapsed it shows only a status-derived outcome line (no read). The full
// round-by-round verdicts + evidence trail load LAZILY on expand, once — settled
// rows must not each fire a per-row `readCourtState` on every refresh (the M16.4
// per-row-court-read scaling limit). Pure getter read: no `useDisputeFlow`, no
// burner / Sepolia write-gating.

import { useState } from "preact/hooks";
import type { PublicClient } from "viem";

import {
  disputeOutcomeLabel,
  isAbandonment,
  readCourtState,
  type CourtState,
} from "@/lib/purchase";

import { useViem } from "@/components/providers/viem-provider";
import { useChain } from "@/components/providers/chain-provider";

import { ClaimSettlement } from "./claim-settlement";
import { CourtProgress } from "./court-progress";

export function DisputeHistory({
  escrowId,
  status,
  isBuyer,
  now,
  collapsedFallback,
}: {
  escrowId: bigint;
  status: number;
  isBuyer: boolean;
  now: number;
  /** Row-level `wasFallback(escrowId)` when the parent already fetched it
   *  (e.g. `findMyPurchases` reads it for terminal rows), so the COLLAPSED
   *  outcome line can say "Settled 50/50" without the lazy court read. */
  collapsedFallback?: boolean;
}) {
  const client = useViem();
  const { chain } = useChain();
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "error" }
    | { kind: "ready"; court: CourtState }
  >({ kind: "idle" });

  // Lazy, once: only read court state when the row is expanded, and never again.
  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && state.kind === "idle") {
      setState({ kind: "loading" });
      (async () => {
        try {
          const court = await readCourtState(escrowId, {
            publicClient: client as unknown as PublicClient,
            chainId: chain.id,
          });
          setState({ kind: "ready", court });
        } catch {
          setState({ kind: "error" });
        }
      })();
    }
  };

  // Collapsed outcome line fires no read of its own: status separates
  // buyer-won from publisher-won, and the 50/50 fallback is honored when the
  // parent passed the row-level `wasFallback` (`collapsedFallback`). Only the
  // abandonment distinction stays expand-only (it needs the fetched
  // `CourtState`'s appealRound + ruling — a deliberate cheap-collapsed
  // tradeoff). `disputeOutcomeLabel` is non-null for terminal 5/6.
  const collapsedOutcome = disputeOutcomeLabel(status, collapsedFallback ?? false, isBuyer);
  const outcome =
    state.kind === "ready"
      ? disputeOutcomeLabel(status, state.court.isFallback, isBuyer, isAbandonment(state.court))
      : collapsedOutcome;

  return (
    <div class="flex flex-col gap-2">
      {outcome && (
        <>
          <div class="alert alert-info text-sm py-2">
            <span>{outcome}</span>
          </div>
          <ClaimSettlement />
        </>
      )}

      <button
        type="button"
        class="btn btn-ghost btn-sm self-start"
        onClick={toggle}
        aria-expanded={expanded}
      >
        {expanded ? "Hide dispute history" : "View dispute history ▸"}
      </button>

      {expanded && (
        <>
          {state.kind === "loading" && (
            <p class="text-sm text-base-content/60 m-0">Loading dispute history…</p>
          )}
          {state.kind === "error" && (
            <p class="text-sm text-error m-0">Couldn't load dispute history — try refreshing.</p>
          )}
          {state.kind === "ready" && <CourtProgress court={state.court} now={now} />}
        </>
      )}
    </div>
  );
}
