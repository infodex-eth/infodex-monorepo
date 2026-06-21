// Owner profile editor (M23.10). Shown only when the connected wallet owns the
// `/user/:address` being viewed AND the chain supports FHE writes (Sepolia) —
// the gate lives in `user.tsx`; this component assumes it. The form seeds from
// the current manifest, builds a sanitised `ProfileManifest` on save, and hands
// it to `useSetProfile` (burner-signed upload → wallet-direct
// `setProfileManifest`). Clearing writes `zeroHash`.

import { useState } from "preact/hooks";

import { buildProfileManifest, useSetProfile, type ProfileManifest } from "@/lib/profile";
import { BusyButton } from "@/components/ui";

interface LinkRow {
  label: string;
  url: string;
}

interface Props {
  /** The current (sanitised) manifest, or null when no profile is set yet. */
  current: ProfileManifest | null;
  /** Whether an on-chain pointer currently exists (gates the Clear action). */
  hasPointer: boolean;
  /** Called after a successful save/clear so the page re-reads. */
  onSaved: () => void;
  onClose: () => void;
}

function phaseLabel(p: ReturnType<typeof useSetProfile>["phase"]): string | null {
  switch (p.kind) {
    case "onboarding":
    case "uploading":
      return p.label;
    case "writing":
      return "Confirm the update in your wallet…";
    default:
      return null;
  }
}

export function ProfileEditModal({ current, hasPointer, onSaved, onClose }: Props) {
  const { phase, busy, save, clear } = useSetProfile();

  const [displayName, setDisplayName] = useState(current?.displayName ?? "");
  const [bio, setBio] = useState(current?.bio ?? "");
  const [avatarUrl, setAvatarUrl] = useState(current?.avatarUrl ?? "");
  const [backdropUrl, setBackdropUrl] = useState(current?.backdropUrl ?? "");
  const [links, setLinks] = useState<LinkRow[]>(
    current?.links?.map((l) => ({ label: l.label, url: l.url })) ?? []
  );
  const [confirmClear, setConfirmClear] = useState(false);

  const setLink = (i: number, patch: Partial<LinkRow>) =>
    setLinks((rows) => rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const addLink = () => setLinks((rows) => [...rows, { label: "", url: "" }]);
  const removeLink = (i: number) => setLinks((rows) => rows.filter((_, j) => j !== i));

  const onSave = async () => {
    const manifest = buildProfileManifest({ displayName, bio, avatarUrl, backdropUrl, links });
    if (await save(manifest)) onSaved();
  };

  const onClear = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    if (await clear()) onSaved();
  };

  const label = phaseLabel(phase);

  return (
    <div class="modal modal-open" role="dialog">
      <div class="modal-box max-w-2xl">
        <h3 class="font-bold text-lg m-0 mb-1">Edit your profile</h3>
        <p class="text-sm text-base-content/70 m-0 mb-4">
          Your profile is public and stored on Arweave. Links and images must be{" "}
          <code class="font-mono">http(s)</code> URLs.
        </p>

        <div class="flex flex-col gap-3">
          <label class="form-control">
            <span class="label-text mb-1">Display name</span>
            <input
              type="text"
              class="input input-bordered w-full"
              value={displayName}
              maxLength={80}
              disabled={busy}
              placeholder="How you want to be known"
              onInput={(e) => setDisplayName((e.target as HTMLInputElement).value)}
            />
          </label>

          <label class="form-control">
            <span class="label-text mb-1">Bio</span>
            <textarea
              class="textarea textarea-bordered w-full"
              rows={4}
              value={bio}
              maxLength={2000}
              disabled={busy}
              placeholder="A short description of what you publish"
              onInput={(e) => setBio((e.target as HTMLTextAreaElement).value)}
            />
          </label>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label class="form-control">
              <span class="label-text mb-1">Avatar URL</span>
              <input
                type="url"
                class="input input-bordered w-full"
                value={avatarUrl}
                disabled={busy}
                placeholder="https://…"
                onInput={(e) => setAvatarUrl((e.target as HTMLInputElement).value)}
              />
            </label>
            <label class="form-control">
              <span class="label-text mb-1">Backdrop URL</span>
              <input
                type="url"
                class="input input-bordered w-full"
                value={backdropUrl}
                disabled={busy}
                placeholder="https://…"
                onInput={(e) => setBackdropUrl((e.target as HTMLInputElement).value)}
              />
            </label>
          </div>

          <div class="flex flex-col gap-2">
            <div class="flex items-center justify-between">
              <span class="label-text">Links</span>
              <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onClick={addLink}>
                + Add link
              </button>
            </div>
            {links.length === 0 && (
              <p class="text-sm text-base-content/50 m-0">No links yet.</p>
            )}
            {links.map((row, i) => (
              <div key={i} class="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  class="input input-bordered input-sm sm:w-1/3"
                  value={row.label}
                  maxLength={80}
                  disabled={busy}
                  placeholder="Label"
                  onInput={(e) => setLink(i, { label: (e.target as HTMLInputElement).value })}
                />
                <input
                  type="url"
                  class="input input-bordered input-sm flex-1"
                  value={row.url}
                  disabled={busy}
                  placeholder="https://…"
                  onInput={(e) => setLink(i, { url: (e.target as HTMLInputElement).value })}
                />
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  disabled={busy}
                  aria-label="Remove link"
                  onClick={() => removeLink(i)}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        </div>

        {label && (
          <div class="alert alert-info text-sm mt-4">
            <span>{label}</span>
          </div>
        )}
        {phase.kind === "error" && (
          <div class="alert alert-error text-sm mt-4">
            <span>{phase.message}</span>
          </div>
        )}

        <div class="modal-action">
          {hasPointer && (
            <BusyButton
              class={confirmClear ? "btn-error btn-sm" : "btn-ghost btn-sm"}
              busy={phase.kind === "writing" && busy}
              disabled={busy}
              onClick={onClear}
            >
              {confirmClear ? "Click again to clear" : "Clear profile"}
            </BusyButton>
          )}
          <div class="flex-1" />
          <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <BusyButton class="btn-primary btn-sm" busy={busy} onClick={onSave}>
            Save profile
          </BusyButton>
        </div>
      </div>
      <div class="modal-backdrop" onClick={() => !busy && onClose()} />
    </div>
  );
}
