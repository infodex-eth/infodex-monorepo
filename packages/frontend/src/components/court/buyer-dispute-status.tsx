// Buyer's read-only dispute status for the escrow they hold, shown on the
// listing-detail page (D6, M24.8).
//
// `usePurchaseFlow` surfaces an `activeEscrow` phase for any escrow ≥ InDispute
// (the buyer already holds `escrowId` + `status` — NO escrow scan here). Before
// M24.8 the panel showed only a "manage it from the Purchased tab" redirect;
// this gives the in-dispute buyer their actual dispute state inline:
//   - terminal `DisputeEnded*` → the lazy `DisputeHistory` (outcome line +
//     expand-on-click round/evidence history) — the same M24.4 component the
//     Purchased tab uses.
//   - a LIVE dispute (InDispute / AwaitingRetrial / AwaitingFinalization) →
//     eager `readCourtState` once + `CourtProgress` (round, juror participation,
//     appeal-window countdown, evidence). Eager is fine: exactly ONE escrow
//     renders per listing-detail page, so the per-row scaling limit that keeps
//     the Purchased tab lazy (M16.4) doesn't apply.
//
// Pure getter reads — no `useDisputeFlow`, no burner / Sepolia write-gating; the
// deep link to the Purchased tab (where actions live) stays in `buy-panel.tsx`.

import { useEffect, useState } from "preact/hooks";
import type { PublicClient } from "viem";

import { isResolvedDispute, readCourtState, type CourtState } from "@/lib/purchase";

import { useViem } from "@/components/providers/viem-provider";
import { useChain } from "@/components/providers/chain-provider";

import { CourtProgress } from "./court-progress";
import { DisputeHistory } from "./dispute-history";

/** Current UNIX time in seconds, ticking on `intervalMs`. Scoped to this
 *  component so the appeal-window countdown ticks without re-rendering the whole
 *  purchase panel (mirrors the account sections' local `useNow`). */
function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** Eager read-only live-dispute view: one `readCourtState` on mount, then the
 *  shared `CourtProgress`. Owns its own loading/error state. */
function LiveDispute({ escrowId, now }: { escrowId: bigint; now: number }) {
  const client = useViem();
  const { chain } = useChain();
  const [state, setState] = useState<
    { kind: "loading" } | { kind: "error" } | { kind: "ready"; court: CourtState }
  >({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    (async () => {
      try {
        const court = await readCourtState(escrowId, {
          publicClient: client as unknown as PublicClient,
          chainId: chain.id,
        });
        if (!cancelled) setState({ kind: "ready", court });
      } catch {
        if (!cancelled) setState({ kind: "error" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, chain.id, escrowId]);

  if (state.kind === "loading") {
    return <p class="text-sm text-base-content/60 m-0">Loading dispute status…</p>;
  }
  if (state.kind === "error") {
    return <p class="text-sm text-error m-0">Couldn't load dispute status — try refreshing.</p>;
  }
  return <CourtProgress court={state.court} now={now} />;
}

export function BuyerDisputeStatus({ escrowId, status }: { escrowId: bigint; status: number }) {
  const now = useNow();
  if (isResolvedDispute(status)) {
    return <DisputeHistory escrowId={escrowId} status={status} isBuyer now={now} />;
  }
  return <LiveDispute escrowId={escrowId} now={now} />;
}
