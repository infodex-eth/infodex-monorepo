// Owner profile editor (M23.10, image uploads M23.11). Shown only when the
// connected wallet owns the `/user/:address` being viewed AND the chain supports
// FHE writes (Sepolia) — the gate lives in `user.tsx`; this component assumes it.
// The form seeds from the current manifest, builds a sanitised `ProfileManifest`
// on save, and hands it to `useSetProfile` (burner-signed upload → wallet-direct
// `setProfileManifest`). Clearing writes `zeroHash`.
//
// Avatar/backdrop are uploaded to Arweave via the burner + Turbo (free-tier,
// client-compressed) through `useProfileImageUpload` — there is no pasted-URL
// path, since the manifest sanitiser restricts those fields to permaweb URLs
// (`safePermawebUrl`). Each upload sets the field; a "Remove" button clears it.
// The uploads are crash-durable: each is recorded in `pending-profile-images`
// the instant it lands, recovered (prefilled) on the next editor open, and
// cleared once the profile is saved/cleared.

import { useEffect, useState } from "preact/hooks";

import {
  buildProfileManifest,
  useProfileImageUpload,
  useSetProfile,
  type ProfileManifest,
} from "@/lib/profile";
import * as pendingProfileImages from "@/lib/profile/pending-profile-images";
import type { ProfileImageKind } from "@/lib/profile/pending-profile-images";
import { useChain } from "@/components/providers/chain-provider";
import { useWallet } from "@/components/providers/viem-wallet-provider";
import { ArweaveImage } from "@/components/profile/arweave-image";
import { ProfileImagePicker } from "@/components/profile/profile-image-picker";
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
  const imageUpload = useProfileImageUpload();
  const { address } = useWallet();
  const { chain } = useChain();
  const chainId = chain.id;

  const [displayName, setDisplayName] = useState(current?.displayName ?? "");
  const [bio, setBio] = useState(current?.bio ?? "");
  const [avatarUrl, setAvatarUrl] = useState(current?.avatarUrl ?? "");
  const [backdropUrl, setBackdropUrl] = useState(current?.backdropUrl ?? "");
  const [links, setLinks] = useState<LinkRow[]>(
    current?.links?.map((l) => ({ label: l.label, url: l.url })) ?? []
  );
  const [confirmClear, setConfirmClear] = useState(false);
  const [recovered, setRecovered] = useState<ProfileImageKind[]>([]);

  // Any step in flight gates the whole form (a save must not race an in-flight
  // image upload's field write / pending row).
  const formBusy = busy || imageUpload.busy;

  const setLink = (i: number, patch: Partial<LinkRow>) =>
    setLinks((rows) => rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const addLink = () => setLinks((rows) => [...rows, { label: "", url: "" }]);
  const removeLink = (i: number) => setLinks((rows) => rows.filter((_, j) => j !== i));

  // Crash-recovery prefill: surface any image uploaded but not yet saved (a
  // reload between `uploadDataItem` and `setProfileManifest`). Seeds the matching
  // URL field with the durable arweave URL and flags it so we can tell the user.
  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    (async () => {
      try {
        const rows = await pendingProfileImages.getByOwner({ walletAddr: address, chainId });
        if (cancelled || rows.length === 0) return;
        const kinds: ProfileImageKind[] = [];
        for (const row of rows) {
          if (row.kind === "avatar") setAvatarUrl(row.url);
          else if (row.kind === "backdrop") setBackdropUrl(row.url);
          kinds.push(row.kind);
        }
        setRecovered(kinds);
      } catch {
        // Best-effort recovery — an IDB read failure just means no prefill.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [address, chainId]);

  // Drop the owner's pending image rows once the profile write commits — the
  // upload is now durably referenced on-chain. Non-fatal on failure (a stale row
  // only triggers a spurious recovery notice next open).
  const clearPendingImages = async () => {
    if (!address) return;
    try {
      const rows = await pendingProfileImages.getByOwner({ walletAddr: address, chainId });
      await Promise.all(rows.map((r) => pendingProfileImages.deletePending(r.id)));
    } catch {
      // ignore
    }
  };

  const onSave = async () => {
    const manifest = buildProfileManifest({ displayName, bio, avatarUrl, backdropUrl, links });
    if (await save(manifest)) {
      await clearPendingImages();
      onSaved();
    }
  };

  const onClear = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    if (await clear()) {
      await clearPendingImages();
      onSaved();
    }
  };

  const label = phaseLabel(phase);

  return (
    <div class="modal modal-open" role="dialog">
      <div class="modal-box max-w-2xl">
        <h3 class="font-bold text-lg m-0 mb-1">Edit your profile</h3>
        <p class="text-sm text-base-content/70 m-0 mb-4">
          Your profile is public and stored on Arweave. Avatar and backdrop images are uploaded to
          Arweave (free, gateway-resilient); links must be <code class="font-mono">http(s)</code>{" "}
          URLs.
        </p>

        <div class="flex flex-col gap-3">
          <label class="form-control">
            <span class="label-text mb-1">Display name</span>
            <input
              type="text"
              class="input input-bordered w-full"
              value={displayName}
              maxLength={80}
              disabled={formBusy}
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
              disabled={formBusy}
              placeholder="A short description of what you publish"
              onInput={(e) => setBio((e.target as HTMLTextAreaElement).value)}
            />
          </label>

          {recovered.length > 0 && (
            <div class="alert alert-info text-sm">
              <span>
                Recovered an unsaved uploaded image{recovered.length > 1 ? "s" : ""} from a previous
                session — save your profile to keep {recovered.length > 1 ? "them" : "it"}.
              </span>
            </div>
          )}

          <div class="grid grid-cols-1 gap-3">
            <div class="flex flex-col gap-2">
              {avatarUrl && (
                <div class="flex items-center gap-3">
                  <ArweaveImage
                    src={avatarUrl}
                    alt="Current avatar"
                    class="w-16 h-16 rounded-full object-cover bg-base-200"
                  />
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    disabled={formBusy}
                    onClick={() => setAvatarUrl("")}
                  >
                    Remove
                  </button>
                </div>
              )}
              <ProfileImagePicker
                label="Avatar"
                kind="avatar"
                phase={imageUpload.phaseFor("avatar")}
                error={imageUpload.errorFor("avatar")}
                disabled={formBusy}
                onUpload={async (file) => {
                  const url = await imageUpload.upload("avatar", file);
                  if (url) setAvatarUrl(url);
                  return url;
                }}
              />
            </div>
            <div class="flex flex-col gap-2">
              {backdropUrl && (
                <div class="flex items-center gap-3">
                  <ArweaveImage
                    src={backdropUrl}
                    alt="Current backdrop"
                    class="h-16 w-28 rounded object-cover bg-base-200"
                  />
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    disabled={formBusy}
                    onClick={() => setBackdropUrl("")}
                  >
                    Remove
                  </button>
                </div>
              )}
              <ProfileImagePicker
                label="Backdrop"
                kind="backdrop"
                phase={imageUpload.phaseFor("backdrop")}
                error={imageUpload.errorFor("backdrop")}
                disabled={formBusy}
                onUpload={async (file) => {
                  const url = await imageUpload.upload("backdrop", file);
                  if (url) setBackdropUrl(url);
                  return url;
                }}
              />
            </div>
          </div>

          <div class="flex flex-col gap-2">
            <div class="flex items-center justify-between">
              <span class="label-text">Links</span>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                disabled={formBusy}
                onClick={addLink}
              >
                + Add link
              </button>
            </div>
            {links.length === 0 && <p class="text-sm text-base-content/50 m-0">No links yet.</p>}
            {links.map((row, i) => (
              <div key={i} class="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  class="input input-bordered input-sm sm:w-1/3"
                  value={row.label}
                  maxLength={80}
                  disabled={formBusy}
                  placeholder="Label"
                  onInput={(e) => setLink(i, { label: (e.target as HTMLInputElement).value })}
                />
                <input
                  type="url"
                  class="input input-bordered input-sm flex-1"
                  value={row.url}
                  disabled={formBusy}
                  placeholder="https://…"
                  onInput={(e) => setLink(i, { url: (e.target as HTMLInputElement).value })}
                />
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  disabled={formBusy}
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
              disabled={formBusy}
              onClick={onClear}
            >
              {confirmClear ? "Click again to clear" : "Clear profile"}
            </BusyButton>
          )}
          <div class="flex-1" />
          <button type="button" class="btn btn-ghost btn-sm" disabled={formBusy} onClick={onClose}>
            Cancel
          </button>
          <BusyButton
            class="btn-primary btn-sm"
            busy={busy}
            disabled={imageUpload.busy}
            onClick={onSave}
          >
            Save profile
          </BusyButton>
        </div>
      </div>
      <div class="modal-backdrop" onClick={() => !formBusy && onClose()} />
    </div>
  );
}
