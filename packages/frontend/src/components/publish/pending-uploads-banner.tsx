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
