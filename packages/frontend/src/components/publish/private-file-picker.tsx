// Mandatory single private-file input. Any MIME type — the bytes ship as
// `/private.enc` after AES-128-GCM encryption (M5) and are never inspected
// by the front-end past `arrayBuffer()`.

import { useRef } from "preact/hooks";
import type { TargetedEvent } from "preact";

interface Props {
  file: File | null;
  onChange: (next: File | null) => void;
  error?: string;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function PrivateFilePicker({ file, onChange, error }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);

  function onPick(e: TargetedEvent<HTMLInputElement, Event>) {
    const next = e.currentTarget.files?.[0] ?? null;
    onChange(next);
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
          error ? "border-error" : "border-base-content/25"
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          class="file-input file-input-bordered w-full"
          onChange={onPick}
        />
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
      {error && (
        <div class="label">
          <span class="label-text-alt text-error">{error}</span>
        </div>
      )}
    </div>
  );
}
