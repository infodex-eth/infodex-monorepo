// Raise-dispute modal (B3). Wallet-direct stake popup, but evidence is now
// MANDATORY at raise (M23.2's 3-arg `raiseDispute` reverts `EmptyEvidence`), so
// the modal mirrors `SubmitEvidenceModal`'s upload-or-paste tracks and emits a
// `SubmitEvidenceInput` the flow resolves to a non-empty `evidenceURI` before
// the wallet popup. v1 offers the Small court only, so there is no tier picker.

import { useState } from "preact/hooks";
import { formatEther } from "viem";

import { BusyButton, Tooltip } from "@/components/ui";
import { isPermawebUrl } from "@/lib/arweave/gateways";
import { safeHttpUrl } from "@/lib/url";
import type { SubmitEvidenceInput } from "@/lib/purchase";

export interface RaiseDisputeModalProps {
  readonly snapshotCourtCostWei: bigint;
  readonly snapshotDeterrenceWei: bigint;
  readonly busy: boolean;
  /** Burner-onboarding / upload progress label (when the evidence track uploads
   *  before the wallet popup). */
  readonly phaseLabel?: string | null;
  readonly error?: string | null;
  readonly onConfirm: (input: SubmitEvidenceInput) => void;
  readonly onClose: () => void;
}

export function RaiseDisputeModal({
  snapshotCourtCostWei,
  snapshotDeterrenceWei,
  busy,
  phaseLabel,
  error,
  onConfirm,
  onClose,
}: RaiseDisputeModalProps) {
  const total = snapshotCourtCostWei + snapshotDeterrenceWei;

  // Evidence input (mirrors SubmitEvidenceModal): a statement + file upload, or
  // an already-hosted URI. Either way the resolved URI is non-empty.
  const [statement, setStatement] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [uriMode, setUriMode] = useState(false);
  const [uri, setUri] = useState("");
  const [reading, setReading] = useState(false);

  const working = busy || reading;
  // Pasted evidence is Arweave-only (court evidence must be permanent + immutable,
  // and the URI is rendered as a clickable link): only a safe http(s) Arweave URL
  // may be submitted. This closes a pre-existing hole where the paste track
  // validated nothing — a `javascript:`/arbitrary URI could be written on-chain.
  // The render side + `use-dispute-flow` gate again as defence-in-depth.
  const safeUri = safeHttpUrl(uri);
  const arweaveUri = safeUri && isPermawebUrl(safeUri) ? safeUri : undefined;
  const canSubmit = uriMode ? arweaveUri !== undefined : statement.trim().length > 0 && file !== null;

  async function confirm() {
    if (working || !canSubmit) return;
    if (uriMode) {
      if (!arweaveUri) return;
      onConfirm({ kind: "uri", evidenceURI: arweaveUri });
      return;
    }
    if (!file) return;
    setReading(true);
    try {
      const fileBytes = new Uint8Array(await file.arrayBuffer());
      onConfirm({
        kind: "upload",
        fileBytes,
        fileName: file.name,
        contentType: file.type || "application/octet-stream",
        statement: statement.trim(),
      });
    } finally {
      setReading(false);
    }
  }

  return (
    <div class="modal modal-open">
      <div class="modal-box max-w-lg">
        <h3 class="font-bold text-lg m-0">Raise a dispute</h3>
        <p class="text-sm text-base-content/80 mt-2">
          This opens a Small fast-lane dispute. The court — the admin plus two AI oracles — votes
          within 24h. You stake the same amount the publisher committed when they listed, so neither
          side is favoured.
        </p>
        <div class="bg-base-200 rounded-box p-3 text-sm mt-3 space-y-1">
          <div class="flex justify-between">
            <span class="inline-flex items-center gap-1">
              Court cost
              <Tooltip tip="Pays the jurors who decide the dispute. You stake the same court cost the publisher committed when they listed." />
            </span>
            <span class="font-mono">{formatEther(snapshotCourtCostWei)} ETH</span>
          </div>
          <div class="flex justify-between">
            <span class="inline-flex items-center gap-1">
              Deterrence
              <Tooltip tip="An extra amount the losing side forfeits — it discourages frivolous disputes and bad listings." />
            </span>
            <span class="font-mono">{formatEther(snapshotDeterrenceWei)} ETH</span>
          </div>
          <div class="flex justify-between font-semibold border-t border-semi-light pt-1">
            <span class="inline-flex items-center gap-1">
              You stake
              <Tooltip tip="Your total to open the dispute (court cost + deterrence), matched to the publisher's commitment so neither side is favoured." />
            </span>
            <span class="font-mono">{formatEther(total)} ETH</span>
          </div>
        </div>

        {/* Mandatory evidence — a dispute must carry a stated claim (M23.2). */}
        <div class="mt-3">
          <span class="text-sm font-medium">Your evidence (required)</span>
          {!uriMode ? (
            <>
              <p class="text-base-content/80 text-sm mt-1">
                Attach a file (screenshot, document, chat log…) and a short statement. It's uploaded
                to Arweave under your burner and submitted with the dispute.
              </p>
              <div class="flex flex-col gap-2 mt-1">
                <label>
                  <span class="text-sm mb-1">Your statement</span>
                  <textarea
                    class="textarea textarea-bordered w-full"
                    rows={3}
                    value={statement}
                    onInput={(e) => setStatement((e.target as HTMLTextAreaElement).value)}
                    disabled={working}
                    placeholder="What does this evidence show?"
                  />
                </label>
                <label>
                  <span class="text-sm mb-1">Evidence file</span>
                  <input
                    type="file"
                    class="file-input file-input-bordered w-full"
                    onChange={(e) => setFile((e.target as HTMLInputElement).files?.[0] ?? null)}
                    disabled={working}
                  />
                </label>
              </div>
              <button
                type="button"
                class="btn btn-link text-info px-0 mt-1"
                onClick={() => setUriMode(true)}
                disabled={working}
              >
                paste an existing evidence URI
              </button>
            </>
          ) : (
            <>
              <p class="text-base-content/80 text-sm mt-1">
                Paste a URI to evidence you've already hosted. It's submitted as-is — no upload, no
                burner.
              </p>
              <label>
                <span class="text-sm mb-1">Evidence URI</span>
                <input
                  type="text"
                  class="input input-bordered w-full"
                  value={uri}
                  onInput={(e) => setUri((e.target as HTMLInputElement).value)}
                  disabled={working}
                  placeholder="https://arweave.net/…"
                />
              </label>
              {uri.trim().length > 0 && !arweaveUri && (
                <p class="text-error text-sm mt-1 m-0">
                  Enter an Arweave link — arweave.net or turbo-gateway.com.
                </p>
              )}
              <button
                type="button"
                class="btn btn-link text-info px-0 mt-1"
                onClick={() => setUriMode(false)}
                disabled={working}
              >
                upload a file instead
              </button>
            </>
          )}
        </div>

        <div class="alert alert-info text-sm mt-3">
          <span>
            v1 runs the Small court only. If the court rules for you, your stake is refunded; if it
            rules for the publisher, you forfeit it.
          </span>
        </div>
        <div class="alert alert-warning text-sm mt-2">
          <span>
            Raising a dispute grants the court (the admin plus two AI oracles) decryption access to
            this listing's content so jurors can rule.
          </span>
        </div>
        {working && phaseLabel && (
          <div class="alert alert-info text-sm mt-2">
            <span>
              <span class="loading loading-spinner loading-xs mr-2" />
              {phaseLabel}
            </span>
          </div>
        )}
        {error && (
          <div class="alert alert-error text-sm mt-2">
            <span>{error}</span>
          </div>
        )}
        <div class="modal-action">
          <button type="button" class="btn btn-ghost" onClick={onClose} disabled={working}>
            Cancel
          </button>
          <BusyButton busy={working} disabled={!canSubmit} class="btn-error" onClick={confirm}>
            {working ? "Raising…" : "Raise dispute"}
          </BusyButton>
        </div>
      </div>
      <div class="modal-backdrop" onClick={working ? undefined : onClose} />
    </div>
  );
}
