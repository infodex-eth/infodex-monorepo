// Passive resume banner for interrupted publish uploads.
//
// Mounted in RootLayout above the routed page. On wallet connect it scans the
// IDB pending-upload store for rows the publish flow committed on-chain but
// never finished uploading to Arweave. Only "committed"/"uploading" rows are
// resumable; a "preflight" row never broadcast its commit, so `resumeUpload`
// throws for it (we skip those). The banner is passive — it surfaces a
// dismissible alert and waits for the user to click Resume, which drives the
// existing `resumeUpload` path (re-POST submitFundTransaction, rebroadcast /
// self-fund the top-up if the balance is short, wait for crediting, then
// stream the four data items and delete the row on success).
//
// Resuming reuses the original IDB row (signed bytes + topUpTxId) — no
// re-derivation — but still needs the connected wallet's burner to sign the
// uploads, so Resume is gated on burner availability exactly like the publish
// flow (derive-on-demand via DeriveBurnerButton when absent). FHE/Turbo are
// Sepolia-only, so the action is also gated on `featuresFor(chainId)`.

import { useEffect, useRef, useState } from "preact/hooks";

import { useBurner } from "@/lib/burner";
import { featuresFor } from "@/lib/chain-config";
import {
  getPendingUploadsByWalletChain,
  resumeUpload,
  type PendingUpload,
  type PendingUploadStatus,
  type UploadPhase,
} from "@/lib/publish";

import { useChain } from "../providers/chain-provider";
import { useViem } from "../providers/viem-provider";
import { useWallet } from "../providers/viem-wallet-provider";
import { DeriveBurnerButton } from "../wallet/derive-burner-button";

/** Statuses the banner can resume. A "preflight" row never broadcast its
 *  commit tx, so `resumeUpload` throws for it — exclude it. */
const RESUMABLE: ReadonlyArray<PendingUploadStatus> = ["committed", "uploading"];

/** Mirror the publish status panel's phase copy so the Resume button can show
 *  meaningful progress through Turbo crediting + the four uploads. */
function uploadPhaseLabel(phase: UploadPhase | null): string {
  switch (phase?.kind) {
    case "checkingBalance":
      return "Checking Turbo balance…";
    case "submittingFundTx":
    case "rebroadcastingTopUp":
    case "buildingFreshTopUp":
      return "Funding upload…";
    case "creditingWait":
      return "Waiting for Turbo credit…";
    case "uploading":
      return `Uploading ${phase.which}/4…`;
    default:
      return "Resuming…";
  }
}

export function PendingUploadsBanner() {
  const { chain } = useChain();
  const publicClient = useViem();
  const { isConnected, address } = useWallet();
  const { burner } = useBurner();
  const features = featuresFor(chain.id);

  const [rows, setRows] = useState<readonly PendingUpload[]>([]);
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<UploadPhase | null>(null);
  const [progressIdx, setProgressIdx] = useState(0);
  const [error, setError] = useState<string | undefined>();
  const [refreshNonce, setRefreshNonce] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  // Scan IDB for interrupted uploads whenever the connected wallet/chain
  // changes (rows are keyed by {wallet, chainId}) or after a resume attempt.
  // Reset the dismissed flag on context change so a fresh session re-surfaces.
  useEffect(() => {
    setDismissed(false);
    if (!isConnected || !address) {
      setRows([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const all = await getPendingUploadsByWalletChain({
          walletAddr: address,
          chainId: chain.id,
        });
        if (!cancelled) setRows(all.filter((r) => RESUMABLE.includes(r.status)));
      } catch (err) {
        console.error("PendingUploadsBanner: scan failed", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isConnected, address, chain.id, refreshNonce]);

  // Abort any in-flight resume on unmount.
  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  async function onResume() {
    if (!burner || !address) return;
    setError(undefined);
    setBusy(true);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    // Snapshot the set; `resumeUpload` deletes each row on success, and we
    // re-scan afterwards so resolved rows drop and survivors stay.
    const targets = rows;
    try {
      for (let i = 0; i < targets.length; i++) {
        if (controller.signal.aborted) break;
        setProgressIdx(i + 1);
        setPhase(null);
        await resumeUpload(
          { id: targets[i].id },
          {
            burner,
            chainId: chain.id,
            publicClient,
            signal: controller.signal,
            onPhase: (p) => setPhase(p),
          },
        );
      }
      setRefreshNonce((n) => n + 1);
    } catch (err: any) {
      if (controller.signal.aborted || err?.name === "AbortError") {
        // User dismissed / unmounted mid-resume — nothing to surface.
      } else {
        setError(err?.shortMessage || err?.message || String(err));
        // Re-scan so any rows that DID finish before the failure drop out.
        setRefreshNonce((n) => n + 1);
      }
    } finally {
      setBusy(false);
      setPhase(null);
      setProgressIdx(0);
    }
  }

  function onDismiss() {
    abortRef.current?.abort();
    setDismissed(true);
  }

  if (!isConnected || dismissed || rows.length === 0) return null;

  const many = rows.length !== 1;

  return (
    <div class="alert alert-warning flex flex-col items-start gap-2 mb-4">
      <div class="flex items-start justify-between gap-2 w-full">
        <span class="grow text-sm">
          <strong>{rows.length}</strong> upload{many ? "s" : ""} didn't finish. Your listing
          {many ? "s are" : " is"} committed on-chain but the Arweave bundle never completed —
          resume to make {many ? "them" : "it"} viewable.
        </span>
        <button type="button" class="btn btn-ghost btn-xs" onClick={onDismiss} aria-label="Dismiss">
          ✕
        </button>
      </div>

      {!features.fheWritesEnabled && (
        <span class="text-sm">
          Switch to <strong>Sepolia (Testnet)</strong> to resume — uploads run on Sepolia only.
        </span>
      )}

      {features.fheWritesEnabled && !burner && (
        <div class="flex flex-col gap-1">
          <span class="text-sm">Derive your burner to resume the upload.</span>
          <DeriveBurnerButton variant="inline" ctaLabel="Derive burner to resume" />
        </div>
      )}

      {features.fheWritesEnabled && burner && (
        <button type="button" class="btn btn-primary btn-sm" onClick={onResume} disabled={busy}>
          {busy ? (
            <>
              <span class="loading loading-spinner loading-xs" />
              {many ? `Resuming ${progressIdx}/${rows.length} — ` : ""}
              {uploadPhaseLabel(phase)}
            </>
          ) : (
            `Resume upload${many ? "s" : ""}`
          )}
        </button>
      )}

      {error && <span class="text-sm text-error wrap-break-words">{error}</span>}
    </div>
  );
}
