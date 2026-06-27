// Submit-evidence modal (B3). Two tracks:
//   - Upload: pick a file + write a statement → uploaded to Arweave under the
//     buyer's burner (funded Turbo balance), wrapped in an ERC-1497 evidence
//     JSON, then `submitEvidence` (wallet-direct) records the URI.
//   - Paste: submit an existing evidence URI as-is (no upload, no burner).
// The burner derivation / funding / upload progress is surfaced via `phaseLabel`.

import { useState } from "preact/hooks";

import { BusyButton } from "@/components/ui";
import { isPermawebUrl } from "@/lib/arweave/gateways";
import { safeHttpUrl } from "@/lib/url";
import type { SubmitEvidenceInput } from "@/lib/purchase";

export interface SubmitEvidenceModalProps {
  readonly busy: boolean;
  readonly phaseLabel?: string | null;
  readonly error?: string | null;
  readonly onSubmit: (input: SubmitEvidenceInput) => void;
  readonly onClose: () => void;
}

export function SubmitEvidenceModal({
  busy,
  phaseLabel,
  error,
  onSubmit,
  onClose,
}: SubmitEvidenceModalProps) {
  const [statement, setStatement] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [uriMode, setUriMode] = useState(false);
  const [uri, setUri] = useState("");
  const [reading, setReading] = useState(false);

  const working = busy || reading;
  // Pasted evidence URIs are written verbatim on-chain and later rendered as a
  // link. Court evidence is Arweave-only (permanent + immutable), so only a safe
  // http(s) Arweave URL may be submitted — this blocks `javascript:`/`data:` AND
  // non-Arweave hosts at the write boundary; the render side gates again.
  const safeUri = safeHttpUrl(uri);
  const arweaveUri = safeUri && isPermawebUrl(safeUri) ? safeUri : undefined;
  const canSubmit = uriMode ? arweaveUri !== undefined : statement.trim().length > 0 && file !== null;

  async function submit() {
    if (working || !canSubmit) return;
    if (uriMode) {
      if (!arweaveUri) return;
      onSubmit({ kind: "uri", evidenceURI: arweaveUri });
      return;
    }
    if (!file) return;
    setReading(true);
    try {
      const fileBytes = new Uint8Array(await file.arrayBuffer());
      onSubmit({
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
        <h3>Submit evidence</h3>
        {!uriMode ? (
          <>
            <p class="text-base-content/80 mt-2">
              Attach a file (screenshot, document, chat log…) and a short statement. It's uploaded
              to Arweave under your burner and the link is submitted to the court.
            </p>
            <div class="flex flex-col gap-2">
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
            <p class="text-base-content/80 mt-2">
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
        {working && phaseLabel && (
          <div class="alert alert-info text-sm mt-3">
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
          <BusyButton busy={working} disabled={!canSubmit} class="btn-primary" onClick={submit}>
            {working ? "Submitting…" : "Submit evidence"}
          </BusyButton>
        </div>
      </div>
      <div class="modal-backdrop" onClick={working ? undefined : onClose} />
    </div>
  );
}
