// Markdown editor for the publish page.
//
// Single inlined `.md` with embedded `data:image/...;base64,...` URLs —
// the spec deliberately avoids a separate image manifest so the public
// body ships as one self-contained data item. Paste / drop / button-pick
// all funnel through the same `embedImage()` helper.

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { TargetedEvent } from "preact";
import MarkdownViewer from "../markdown-viewer";
import { expandInlineImages, inlineImageToken, type InlineImageMap } from "@/lib/markdown-images";

type Tab = "edit" | "preview";

interface Props {
  value: string;
  onInput: (next: string) => void;
  placeholder?: string;
  /** Optional error string surfaced under the textarea. */
  error?: string;
  /** Collapsed-token → full data-URL map for inlined images. Held in the
   *  parent's form state; expanded back to real bytes for preview + upload. */
  images: InlineImageMap;
  /** Register a freshly embedded image's full data URL under its token id. */
  onInsertImage: (id: number, dataUrl: string) => void;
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
  insertion: string
): { next: string; cursor: number } {
  const start = textarea.selectionStart ?? current.length;
  const end = textarea.selectionEnd ?? start;
  const next = current.slice(0, start) + insertion + current.slice(end);
  return { next, cursor: start + insertion.length };
}

export function MarkdownEditor({
  value,
  onInput,
  placeholder,
  error,
  images,
  onInsertImage,
}: Props) {
  const [tab, setTab] = useState<Tab>("edit");
  const [warning, setWarning] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nextImageId = useRef(0);
  // Optional max display height (px) applied to the next inserted image as a
  // `|H` alt suffix (`![alt|H](url)`). Width scales to keep aspect ratio, capped
  // to the container. Empty = intrinsic size.
  const [imgHeight, setImgHeight] = useState("");

  // Reflect the true uploaded size (`/public.md` ships the expanded data URLs),
  // not the collapsed-token length shown in the textarea.
  const byteSize = useMemo(
    () => new TextEncoder().encode(expandInlineImages(value, images)).length,
    [value, images]
  );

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
        `Image "${file.name}" is ${(file.size / 1024).toFixed(0)} kB — over the ${MAX_IMAGE_BYTES / 1000} kB inline cap.`
      );
      return;
    }
    const dataUrl = await fileToDataUrl(file);
    const baseAlt = file.name.replace(/\.[^.]+$/, "") || "image";
    // A set height field becomes a `|H` alt suffix → `![alt|H](url)`. The
    // `|H` lives in the alt (outside the `(...)` URL), so `expandInlineImages`
    // / `TOKEN_RE` (which only match inside `(...)`) are unaffected.
    const h = imgHeight.trim();
    const alt = /^[1-9]\d*$/.test(h) ? `${baseAlt}|${h}` : baseAlt;
    // Collapse the (multi-KB) data URL to a short token in the editor text and
    // stash the real URL in the parent's side-map under the same id, so it can
    // be expanded back for preview + upload.
    const id = ++nextImageId.current;
    onInsertImage(id, dataUrl);
    const token = inlineImageToken(id, file.type || "application/octet-stream");
    const insertion = `![${alt}](${token})\n`;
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
          <label
            class="flex items-center gap-1 text-sm text-base-content/60"
            title="Optional max height (px) for the next inserted image. Width scales to keep aspect ratio, capped to the container."
          >
            <span>Max Height</span>
            <input
              type="number"
              min="1"
              inputmode="numeric"
              class="input input-bordered input-sm w-16"
              placeholder="px"
              value={imgHeight}
              onInput={(e) => setImgHeight((e.target as HTMLInputElement).value)}
            />
          </label>
          <button
            type="button"
            class="btn btn-sm btn-ghost"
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
          <span class="text-sm text-base-content/60">{(byteSize / 1024).toFixed(1)} kB</span>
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
        <div class="border border-base-300 rounded-box p-4 min-h-48 prose max-w-none">
          {value.trim().length === 0 ? (
            <p class="text-base-content/60">Nothing to preview yet.</p>
          ) : (
            <MarkdownViewer markdown={expandInlineImages(value, images)} safe />
          )}
        </div>
      )}

      {warning && <small class="text-warning">{warning}</small>}
      {error && <small class="text-error">{error}</small>}
    </div>
  );
}
