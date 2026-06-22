// Profile image picker (M23.11) — a small, dedicated control rendered beside the
// avatar/backdrop URL fields in the edit modal. NOT the listing
// `private-file-picker.tsx` (that one is hard-wired to encrypted-listing copy);
// this only copies its dashed-box visual. Picks an image, shows a local
// object-URL thumbnail, and on "Upload to Arweave" hands the File to the modal's
// `useProfileImageUpload`. On success the modal drops the returned permaweb URL
// into the editable URL field and this resets for a possible re-pick.

import { useEffect, useRef, useState } from "preact/hooks";
import type { TargetedEvent } from "preact";

import { BusyButton } from "@/components/ui";
import type { ProfileImageKind } from "@/lib/profile/pending-profile-images";
import type { ProfileImageUploadPhase } from "@/lib/profile/use-profile-image-upload";

interface Props {
  /** Human label for the slot, e.g. "Avatar" / "Backdrop". */
  label: string;
  kind: ProfileImageKind;
  /** Upload phase for THIS slot (from `phaseFor(kind)`). */
  phase: ProfileImageUploadPhase;
  /** Upload error for THIS slot (from `errorFor(kind)`), or null. */
  error: string | null;
  /** Disable picking/uploading (e.g. while the profile is being saved). */
  disabled?: boolean;
  /** Compress + free-tier-upload `file`; resolves the permanent arweave URL, or
   *  null on error (the error surfaces via `error`). */
  onUpload: (file: File) => Promise<string | null>;
}

function busyLabel(phase: ProfileImageUploadPhase): string | null {
  switch (phase) {
    case "compressing":
      return "Compressing…";
    case "signing":
      return "Signing…";
    case "uploading":
      return "Uploading…";
    default:
      return null;
  }
}

export function ProfileImagePicker({ label, phase, error, disabled, onUpload }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const busy = phase !== "idle";

  // Revoke the local preview object URL when it changes / on unmount (the
  // `buy-panel.tsx` precedent — cleanup closes over the previous value).
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  function selectFile(next: File | null) {
    setFile(next);
    setPreviewUrl(next ? URL.createObjectURL(next) : null);
  }

  function onPick(e: TargetedEvent<HTMLInputElement, Event>) {
    selectFile(e.currentTarget.files?.[0] ?? null);
  }

  async function handleUpload() {
    if (!file) return;
    const url = await onUpload(file);
    if (url) {
      // Uploaded — the editable URL field now holds the permanent URL; reset.
      selectFile(null);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <div class="form-control w-full">
      <div class="label">
        <span class="label-text">{label} image</span>
        <span class="label-text-alt text-base-content/60">compressed · uploaded free to Arweave</span>
      </div>
      <div
        class={`border border-dashed rounded-box p-3 flex flex-col gap-2 ${
          error ? "border-error" : "border-base-content/25"
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          class="file-input file-input-bordered file-input-sm w-full"
          disabled={disabled || busy}
          onChange={onPick}
        />
        {previewUrl && (
          <img src={previewUrl} alt="" class="max-h-32 w-auto self-start rounded-box object-cover" />
        )}
        {file && (
          <BusyButton
            class="btn-primary btn-sm self-start"
            busy={busy}
            disabled={disabled}
            onClick={handleUpload}
          >
            {busyLabel(phase) ?? "Upload to Arweave"}
          </BusyButton>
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
