// Profile-image upload orchestrator (M23.11). A small Preact hook the edit
// modal drives, one call per slot (avatar/backdrop). Mirrors `useSetProfile`'s
// deps wiring (`useWallet`/`useChain`/`useBurner` + a lazy `ensureBurner`) but
// does only burner work — there is NO on-chain write here; the uploaded id is
// later folded into the manifest by `useSetProfile.save`.
//
// Flow per slot: ensure a burner → `compressImage` (client-side, to the free
// tier) → `uploadProfileImage` (burner-signed, free Turbo) → persist a
// crash-durable `pending-profile-images` row the instant the upload returns →
// return the `https://arweave.net/<id>` URL for the modal to drop into the field.

import { useCallback, useState } from "preact/hooks";

import { useBurner, type Burner } from "@/lib/burner";
import { errMessage } from "@/lib/fmt";
import { useChain } from "@/components/providers/chain-provider";
import { useWallet } from "@/components/providers/viem-wallet-provider";

import { AVATAR_COMPRESS, BACKDROP_COMPRESS, compressImage } from "./compress-image";
import { uploadProfileImage, type ProfileUploadPhase } from "./profile-io";
import * as pendingProfileImages from "./pending-profile-images";
import { profileImageKey, type ProfileImageKind } from "./pending-profile-images";

export type ProfileImageUploadPhase = "idle" | "compressing" | ProfileUploadPhase;

interface SlotState {
  readonly phase: ProfileImageUploadPhase;
  readonly error: string | null;
}

const IDLE_SLOT: SlotState = { phase: "idle", error: null };

export interface UseProfileImageUpload {
  /** Compress + free-tier-upload `file` for `kind`, persist a durable pending
   *  row, and resolve the `https://arweave.net/<id>` URL — or `null` on error
   *  (surfaced via `errorFor`). */
  upload(kind: ProfileImageKind, file: File): Promise<string | null>;
  phaseFor(kind: ProfileImageKind): ProfileImageUploadPhase;
  errorFor(kind: ProfileImageKind): string | null;
  /** True while either slot is mid-upload — the modal gates Save on it so a
   *  save can't race an in-flight upload's field write / pending row. */
  busy: boolean;
}

function compressFor(kind: ProfileImageKind) {
  return kind === "avatar" ? AVATAR_COMPRESS : BACKDROP_COMPRESS;
}

export function useProfileImageUpload(): UseProfileImageUpload {
  const { address } = useWallet();
  const { chain } = useChain();
  const { burner, derive } = useBurner();

  const [slots, setSlots] = useState<Record<ProfileImageKind, SlotState>>({
    avatar: IDLE_SLOT,
    backdrop: IDLE_SLOT,
  });

  const patchSlot = useCallback((kind: ProfileImageKind, patch: Partial<SlotState>) => {
    setSlots((s) => ({ ...s, [kind]: { ...s[kind], ...patch } }));
  }, []);

  const ensureBurner = useCallback(
    async (): Promise<Burner> => burner ?? (await derive()),
    [burner, derive]
  );

  const upload = useCallback(
    async (kind: ProfileImageKind, file: File): Promise<string | null> => {
      if (!address) {
        patchSlot(kind, { phase: "idle", error: "Connect your wallet to upload an image." });
        return null;
      }
      const chainId = chain.id;
      try {
        patchSlot(kind, { phase: "compressing", error: null });
        const b = await ensureBurner();
        const { bytes, contentType } = await compressImage(file, compressFor(kind));
        const { id, url } = await uploadProfileImage(
          bytes,
          contentType,
          { burner: b, chainId },
          (p) => patchSlot(kind, { phase: p })
        );
        // Persist BEFORE returning so a reload between here and the profile save
        // recovers the upload (durability). Public id only — no secrets.
        await pendingProfileImages.put({
          id: profileImageKey({ walletAddr: address, chainId, kind }),
          walletAddr: address,
          chainId,
          kind,
          arweaveId: id,
          url,
          createdAt: Date.now(),
        });
        patchSlot(kind, { phase: "idle", error: null });
        return url;
      } catch (err) {
        patchSlot(kind, { phase: "idle", error: errMessage(err) });
        return null;
      }
    },
    [address, chain.id, ensureBurner, patchSlot]
  );

  const phaseFor = useCallback((kind: ProfileImageKind) => slots[kind].phase, [slots]);
  const errorFor = useCallback((kind: ProfileImageKind) => slots[kind].error, [slots]);
  const busy = slots.avatar.phase !== "idle" || slots.backdrop.phase !== "idle";

  return { upload, phaseFor, errorFor, busy };
}
