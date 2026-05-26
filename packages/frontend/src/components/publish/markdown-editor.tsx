// Markdown editor for the publish page.
//
// Single inlined `.md` with embedded `data:image/...;base64,...` URLs —
// the spec deliberately avoids a separate image manifest so the public
// body ships as one self-contained data item. Paste / drop / button-pick
// all funnel through the same `embedImage()` helper.

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { TargetedEvent } from "preact";
import MarkdownViewer from "../markdown-viewer";

type Tab = "edit" | "preview";

interface Props {
  value: string;
  onInput: (next: string) => void;
  placeholder?: string;
  /** Optional error string surfaced under the textarea. */
  error?: string;
}

const MAX_IMAGE_BYTES = 1_000_000; // 1 MB per inlined image — keeps `/public.md` under a few MB even for image-heavy listings.

async function fileToDataUrl(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = btoa(binary);
  return `data:${file.type || "application/octet-stream"};base64,${b64}`;
}

function insertAtCursor(
  textarea: HTMLTextAreaElement,
  current: string,
  insertion: string,
): { next: string; cursor: number } {
  const start = textarea.selectionStart ?? current.length;
  const end = textarea.selectionEnd ?? start;
  const next = current.slice(0, start) + insertion + current.slice(end);
  return { next, cursor: start + insertion.length };
}

export function MarkdownEditor({ value, onInput, placeholder, error }: Props) {
  const [tab, setTab] = useState<Tab>("edit");
  const [warning, setWarning] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const byteSize = useMemo(() => new TextEncoder().encode(value).length, [value]);

  // Auto-grow the textarea up to a cap. Avoids a tiny scroll-locked box on
  // the publish page where the user is composing a real listing.
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 640)}px`;
  }, [value, tab]);

  async function embedImage(file: File) {
    if (!file.type.startsWith("image/")) {
      setWarning(`Skipped non-image attachment "${file.name}".`);
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setWarning(
        `Image "${file.name}" is ${(file.size / 1024).toFixed(0)} kB — over the ${MAX_IMAGE_BYTES / 1000} kB inline cap.`,
      );
      return;
    }
    const dataUrl = await fileToDataUrl(file);
    const alt = file.name.replace(/\.[^.]+$/, "") || "image";
    const insertion = `![${alt}](${dataUrl})\n`;
    const ta = textareaRef.current;
    if (!ta) {
      onInput(value + insertion);
    } else {
      const { next, cursor } = insertAtCursor(ta, value, insertion);
      onInput(next);
      requestAnimationFrame(() => {
        ta.focus();
        ta.setSelectionRange(cursor, cursor);
      });
    }
    setWarning(null);
  }

  function onPaste(e: TargetedEvent<HTMLTextAreaElement, ClipboardEvent>) {
    const items = e.clipboardData?.items ?? null;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          void embedImage(file);
          return;
        }
      }
    }
  }

  function onDrop(e: TargetedEvent<HTMLTextAreaElement, DragEvent>) {
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    e.preventDefault();
    for (let i = 0; i < files.length; i++) {
      void embedImage(files[i]);
    }
  }

  function onDragOver(e: TargetedEvent<HTMLTextAreaElement, DragEvent>) {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  }

  async function onPickImage(e: TargetedEvent<HTMLInputElement, Event>) {
    const file = e.currentTarget.files?.[0];
    if (file) await embedImage(file);
    // After `await`, dispatch is over and `e.currentTarget` is null per the
    // DOM spec — reset via the ref instead so the same file can be picked
    // again (the input fires `change` only on value transitions).
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  return (
    <div class="flex flex-col gap-2">
      <div role="tablist" class="tabs tabs-bordered">
        <button
          type="button"
          role="tab"
          class={`tab${tab === "edit" ? " tab-active" : ""}`}
          onClick={() => setTab("edit")}
        >
          Edit
        </button>
        <button
          type="button"
          role="tab"
          class={`tab${tab === "preview" ? " tab-active" : ""}`}
          onClick={() => setTab("preview")}
        >
          Preview
        </button>
        <div class="ml-auto flex items-center gap-2 px-2">
          <button
            type="button"
            class="btn btn-xs btn-ghost"
            onClick={() => fileInputRef.current?.click()}
          >
            Insert image
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            class="hidden"
            onChange={onPickImage}
          />
          <span class="text-xs text-base-content/60">{(byteSize / 1024).toFixed(1)} kB</span>
        </div>
      </div>

      {tab === "edit" ? (
        <textarea
          ref={textareaRef}
          class={`textarea textarea-bordered w-full font-mono text-sm leading-relaxed${
            error ? " textarea-error" : ""
          }`}
          rows={12}
          value={value}
          placeholder={placeholder ?? "Write Markdown. Paste or drop images to embed inline."}
          onInput={(e) => onInput((e.target as HTMLTextAreaElement).value)}
          onPaste={onPaste}
          onDrop={onDrop}
          onDragOver={onDragOver}
        />
      ) : (
        <div class="border border-base-300 rounded-box p-4 min-h-[12rem] prose max-w-none">
          {value.trim().length === 0 ? (
            <p class="text-base-content/60">Nothing to preview yet.</p>
          ) : (
            <MarkdownViewer markdown={value} />
          )}
        </div>
      )}

      {warning && <small class="text-warning">{warning}</small>}
      {error && <small class="text-error">{error}</small>}
    </div>
  );
}
