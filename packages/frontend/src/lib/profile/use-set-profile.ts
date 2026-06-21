// Own-profile edit orchestrator (M23.10). A Preact hook driving the owner's
// save/clear actions on `/user/:address`. Mirrors `use-dispute-flow`'s glue
// (write-deps from the providers + a lazy `ensureBurner`) but is much smaller:
// the only burner work is signing the (free-tier) manifest upload; the on-chain
// `setProfileManifest` is wallet-direct.

import { useCallback, useRef, useState } from "preact/hooks";
import { zeroHash, type Hex, type PublicClient } from "viem";

import { useBurner, type Burner } from "@/lib/burner";
import { errMessage } from "@/lib/fmt";
import type { PurchaseWriteDeps } from "@/lib/purchase/buy";
import { useChain } from "@/components/providers/chain-provider";
import { useViem } from "@/components/providers/viem-provider";
import { useWallet } from "@/components/providers/viem-wallet-provider";

import type { ProfileManifest } from "./manifest";
import { setProfileManifestWrite, uploadProfileManifest, type ProfileUploadPhase } from "./profile-io";

export type ProfileEditPhase =
  | { kind: "idle" }
  | { kind: "onboarding"; label: string }
  | { kind: "uploading"; label: string }
  | { kind: "writing" }
  | { kind: "error"; message: string };

export interface UseSetProfile {
  readonly phase: ProfileEditPhase;
  /** True while any step is in flight — gate the form. */
  readonly busy: boolean;
  /** Upload the manifest + point the on-chain profile at it. */
  save(manifest: ProfileManifest): Promise<boolean>;
  /** Clear the on-chain pointer (`zeroHash`) — no upload. */
  clear(): Promise<boolean>;
  reset(): void;
}

function uploadLabel(p: ProfileUploadPhase): string {
  return p === "signing" ? "Signing your profile…" : "Uploading your profile to Arweave…";
}

export function useSetProfile(): UseSetProfile {
  const client = useViem();
  const { wallet, address } = useWallet();
  const { chain } = useChain();
  const { burner, derive } = useBurner();

  const [phase, setPhase] = useState<ProfileEditPhase>({ kind: "idle" });
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  const getWriteDeps = useCallback((): PurchaseWriteDeps | null => {
    if (!wallet || !address) return null;
    return {
      walletClient: wallet,
      walletAddr: address,
      walletChain: chain,
      publicClient: client as unknown as PublicClient,
      chainId: chain.id,
    };
  }, [wallet, address, chain, client]);

  const ensureBurner = useCallback(
    async (): Promise<Burner> => burner ?? (await derive()),
    [burner, derive]
  );

  const writePointer = useCallback(
    async (manifestId: Hex, deps: PurchaseWriteDeps): Promise<void> => {
      setPhase({ kind: "writing" });
      await setProfileManifestWrite(manifestId, deps);
      setPhase({ kind: "idle" });
    },
    []
  );

  const save = useCallback(
    async (manifest: ProfileManifest): Promise<boolean> => {
      const deps = getWriteDeps();
      if (!deps) return false;
      try {
        setPhase({ kind: "onboarding", label: "Preparing your burner…" });
        const b = await ensureBurner();
        setPhase({ kind: "uploading", label: uploadLabel("signing") });
        const { manifestId } = await uploadProfileManifest(
          manifest,
          { burner: b, chainId: deps.chainId },
          (p) => setPhase((c) => (c.kind === "uploading" ? { ...c, label: uploadLabel(p) } : c))
        );
        await writePointer(manifestId, deps);
        return true;
      } catch (err) {
        setPhase({ kind: "error", message: errMessage(err) });
        return false;
      }
    },
    [getWriteDeps, ensureBurner, writePointer]
  );

  const clear = useCallback(async (): Promise<boolean> => {
    const deps = getWriteDeps();
    if (!deps) return false;
    try {
      await writePointer(zeroHash, deps);
      return true;
    } catch (err) {
      setPhase({ kind: "error", message: errMessage(err) });
      return false;
    }
  }, [getWriteDeps, writePointer]);

  const reset = useCallback(() => setPhase({ kind: "idle" }), []);

  const busy =
    phase.kind === "onboarding" || phase.kind === "uploading" || phase.kind === "writing";

  return { phase, busy, save, clear, reset };
}
