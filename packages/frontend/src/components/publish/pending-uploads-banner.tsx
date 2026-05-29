// Pending-uploads banner (M14).
//
// Lists IDB rows matching the current `{wallet, chainId}` whose listing has
// already committed on-chain but whose four ANS-104 data items haven't
// finished uploading. The user can click Resume to drive the uploads on the
// current device (re-deriving the credit state, rebroadcasting the standalone
// Turbo top-up tx if needed). Hidden when there are no resumable rows.
//
// Rows at `status: "preflight"` are pre-commit orphans (commit never reached
// the burner) and are not surfaced here — those need the publish form's full
// pipeline to recover the AES key + FHE handle. v1 lets them age out
// silently; future work could add an explicit "discard" CTA.

import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Address, PublicClient } from "viem";
import type { Chain } from "viem/chains";

import type { Burner } from "@/lib/burner";
import {
  getPendingUploadsByWalletChain,
  resumeUpload,
  type PendingUpload,
  type UploadPhase,
} from "@/lib/publish";

interface Props {
  readonly walletAddr: Address | null;
  readonly chainId: number;
  readonly burner: Burner | null;
  readonly publicClient: PublicClient;
  readonly walletChain: Chain;
}

interface RowState {
  readonly row: PendingUpload;
  readonly title: string;
}

type RowPhase =
  | { kind: "idle" }
  | { kind: "running"; phase: UploadPhase }
  | { kind: "error"; message: string };

/** Decode the metaEvidence Blob's `title` (or fall back to a shortened
 *  manifestId) without keeping the bytes in memory longer than needed. */
async function readTitle(row: PendingUpload): Promise<string> {
  try {
    const meBytes = await row.dataItems.metaEvidence.arrayBuffer();
    const text = new TextDecoder().decode(meBytes);
    // ANS-104 signed data items embed a JSON payload inside the data field;
    // for v1 we know the metaEvidence blob is the signed ANS-104 wrapper,
    // not raw JSON. Look for `"title":"…"` substring as a cheap heuristic.
    const m = text.match(/"title"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) return JSON.parse(`"${m[1]}"`);
  } catch {
    // ignore
  }
  return `Listing ${row.manifestId.slice(0, 10)}…${row.manifestId.slice(-6)}`;
}

function formatPhase(phase: UploadPhase): string {
  switch (phase.kind) {
    case "checkingBalance":
      return "Checking Turbo balance…";
    case "submittingFundTx":
      return "Notifying Turbo of the top-up tx…";
    case "rebroadcastingTopUp":
      return "Re-broadcasting top-up tx…";
    case "buildingFreshTopUp":
      return "Building a fresh top-up tx…";
    case "creditingWait": {
      const cur = phase.currentBalanceWinc;
      return cur !== undefined
        ? `Crediting — ${cur.toString()} / ${phase.expectedBalanceWinc.toString()} winc`
        : "Waiting for Turbo balance…";
    }
    case "uploading":
      return `Uploading ${phase.which}/4…`;
  }
}

export function PendingUploadsBanner({
  walletAddr,
  chainId,
  burner,
  publicClient,
  walletChain: _walletChain,
}: Props) {
  const [rows, setRows] = useState<RowState[]>([]);
  const [rowPhases, setRowPhases] = useState<Record<string, RowPhase>>({});
  const aborters = useRef<Map<string, AbortController>>(new Map());

  const refresh = useCallback(async () => {
    if (!walletAddr) {
      setRows([]);
      return;
    }
    const all = await getPendingUploadsByWalletChain({ walletAddr, chainId });
    const resumable = all.filter(
      (r) => r.status === "committed" || r.status === "uploading",
    );
    const withTitles = await Promise.all(
      resumable.map(async (r) => ({ row: r, title: await readTitle(r) })),
    );
    setRows(withTitles);
  }, [walletAddr, chainId]);

  useEffect(() => {
    void refresh();
    return () => {
      for (const ac of aborters.current.values()) ac.abort();
      aborters.current.clear();
    };
  }, [refresh]);

  const onResume = useCallback(
    async (id: string) => {
      if (!burner) return;
      const ac = new AbortController();
      aborters.current.set(id, ac);
      setRowPhases((prev) => ({ ...prev, [id]: { kind: "running", phase: { kind: "checkingBalance" } } }));
      try {
        await resumeUpload(
          { id },
          {
            burner,
            chainId,
            publicClient,
            signal: ac.signal,
            onPhase: (phase) => {
              setRowPhases((prev) => ({ ...prev, [id]: { kind: "running", phase } }));
            },
          },
        );
        // Drop the per-row state and refresh; the row is gone from IDB.
        setRowPhases((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        await refresh();
      } catch (err: unknown) {
        if (ac.signal.aborted) return;
        const message =
          err instanceof Error ? err.message : typeof err === "string" ? err : "Resume failed";
        setRowPhases((prev) => ({ ...prev, [id]: { kind: "error", message } }));
      } finally {
        aborters.current.delete(id);
      }
    },
    [burner, chainId, publicClient, refresh],
  );

  const visibleRows = useMemo(() => rows, [rows]);

  if (!walletAddr || visibleRows.length === 0) return null;

  return (
    <div class="border border-base-300 rounded-box p-4 bg-base-200/40 flex flex-col gap-3 mb-4">
      <div class="flex items-center justify-between">
        <strong class="text-sm">
          {visibleRows.length} listing{visibleRows.length === 1 ? "" : "s"} ready to finish
          uploading
        </strong>
        <small class="text-base-content/70">Resume on this device</small>
      </div>
      <ul class="flex flex-col gap-2">
        {visibleRows.map(({ row, title }) => {
          const state = rowPhases[row.id] ?? { kind: "idle" };
          const isRunning = state.kind === "running";
          return (
            <li
              key={row.id}
              class="flex items-center justify-between gap-3 rounded-box border border-base-300 px-3 py-2 bg-base-100"
            >
              <div class="flex flex-col gap-0.5 min-w-0">
                <span class="text-sm font-medium truncate">{title}</span>
                <code class="text-xs text-base-content/60 truncate">
                  {row.manifestId.slice(0, 10)}…{row.manifestId.slice(-8)}
                </code>
                {state.kind === "running" && (
                  <span class="text-xs text-base-content/70">{formatPhase(state.phase)}</span>
                )}
                {state.kind === "error" && (
                  <span class="text-xs text-error break-words">{state.message}</span>
                )}
              </div>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                onClick={() => onResume(row.id)}
                disabled={isRunning || !burner}
              >
                {isRunning ? (
                  <>
                    <span class="loading loading-spinner loading-xs" />
                    Resuming…
                  </>
                ) : state.kind === "error" ? (
                  "Retry"
                ) : (
                  "Resume"
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
