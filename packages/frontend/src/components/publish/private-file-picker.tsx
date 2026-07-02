// Mandatory single private-file input. Any MIME type — the bytes ship as
// `/private.enc` after AES-128-GCM encryption (M5) and are never inspected
// by the front-end past `arrayBuffer()`.

import { useRef, useState } from "preact/hooks";
import type { TargetedEvent } from "preact";

interface Props {
  file: File | null;
  onChange: (next: File | null) => void;
  error?: string;
}

/** Read the picked file into memory NOW and hand back a memory-backed `File`.
 *  iOS webviews (wallet dapp browsers) invalidate `<input type=file>` handles
 *  once the webview is suspended (native signing sheet, backgrounding), so a
 *  lazy `arrayBuffer()` at submit time throws WebKit's `NotFoundError` ("The
 *  object can not be found here."). Buffering at pick time makes every later
 *  read of the held File infallible, and a stale-at-pick file fails here —
 *  where re-picking is natural. Name/type/lastModified are preserved (the
 *  publish flow records name + MIME into the AES plaintext header, M25.1). */
export async function bufferPickedFile(file: File): Promise<File> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return new File([bytes], file.name, { type: file.type, lastModified: file.lastModified });
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function PrivateFilePicker({ file, onChange, error }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  // Picker-owned read failure, kept separate from the `error` prop: that slot
  // belongs to the parent's field validation ("Private file is required"),
  // which legitimately re-appears alongside this once `onChange(null)` lands.
  const [readError, setReadError] = useState<string | undefined>(undefined);

  async function onPick(e: TargetedEvent<HTMLInputElement, Event>) {
    const picked = e.currentTarget.files?.[0] ?? null;
    setReadError(undefined);
    if (!picked) {
      onChange(null);
      return;
    }
    setReading(true);
    try {
      onChange(await bufferPickedFile(picked));
    } catch {
      setReadError("Couldn't read that file — please select it again.");
      onChange(null);
      // Reset the native input so its filename text doesn't claim a file we
      // failed to read.
      if (inputRef.current) inputRef.current.value = "";
    } finally {
      setReading(false);
    }
  }

  return (
    <div class="form-control w-full">
      <div class="label">
        <span class="label-text">Private file (required)</span>
        <span class="label-text-alt text-base-content/60">
          encrypted as <code>/private.enc</code>
        </span>
      </div>
      <div
        class={`border border-dashed rounded-box p-4 flex flex-col gap-2 ${
          error || readError ? "border-error" : "border-base-content/25"
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          class="file-input file-input-bordered w-full"
          onChange={onPick}
          disabled={reading}
        />
        {reading && <span class="text-sm text-base-content/60">Reading file…</span>}
        {file && (
          <div class="flex items-center justify-between text-sm">
            <span class="font-mono break-all">{file.name}</span>
            <span class="text-base-content/60 shrink-0 ml-2">
              {formatBytes(file.size)}
              {file.type ? ` · ${file.type}` : ""}
            </span>
          </div>
        )}
      </div>
      {readError && (
        <div class="label">
          <span class="label-text-alt text-error">{readError}</span>
        </div>
      )}
      {error && (
        <div class="label">
          <span class="label-text-alt text-error">{error}</span>
        </div>
      )}
    </div>
  );
}
