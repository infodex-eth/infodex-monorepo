// Buyer dispute orchestrator (B3). A Preact hook that loads a single escrow's
// court state and drives the raise → evidence → appeal → finalize actions.
// Mirrors `use-purchase-flow.ts` (phase union + `getDeps` glue + `phaseRef` +
// `friendlyError` + `retry`).
//
// Write tiers (see `dispute.ts`): raise / finalize / fallback / default and the
// `submitEvidence` write are wallet-direct; the evidence ARTIFACT upload and the
// `appeal` write go through the buyer's burner stack — so those two actions
// derive the burner (one EIP-712 prompt) and, for appeal, `ensureBurnerStack`
// (register + proxy deploy) before acting.

import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { Address, PublicClient } from "viem";

import { featuresFor } from "@/lib/chain-config";
import { isPermawebUrl } from "@/lib/arweave/gateways";
import {
  ensureBurnerStack,
  useBurner,
  type Burner,
  type EnsureStackPhase,
} from "@/lib/burner";
import type { StakeOpDeps, StakeOpPhase } from "@/lib/listings/manage";
import { useChain } from "@/components/providers/chain-provider";
import { useViem } from "@/components/providers/viem-provider";
import { useWallet } from "@/components/providers/viem-wallet-provider";

import type { PurchaseWriteDeps } from "./buy";
import { ESCROW_STATUS } from "./escrow";
import {
  appealViaProxy,
  appealValueFor,
  claimPassedDeadline,
  executeAppealFallback,
  finalizeIfAppealWindowClosed,
  friendlyDisputeError,
  raiseDispute,
  readCourtState,
  submitEvidenceWrite,
  triggerDefaultFinalization,
  uploadEvidenceArtifact,
  type BurnerUploadDeps,
  type CourtState,
  type DisputeAction,
  type EvidenceUploadPhase,
} from "./dispute";
import { finalizeCourtRound } from "./finalize";

/** Evidence submission is either a buyer-pasted URI (wallet-direct) or a file to
 *  upload to Arweave via the burner (funded), then submit. */
export type SubmitEvidenceInput =
  | { kind: "uri"; evidenceURI: string }
  | {
      kind: "upload";
      fileBytes: Uint8Array;
      fileName: string;
      contentType: string;
      statement: string;
    };

export type DisputePhase =
  | { kind: "loading" }
  | { kind: "ready"; court: CourtState }
  | { kind: "raising"; court: CourtState }
  | { kind: "onboarding"; court: CourtState; label: string }
  | { kind: "uploading"; court: CourtState; label: string }
  | { kind: "submittingEvidence"; court: CourtState }
  | { kind: "appealing"; court: CourtState; label: string }
  | { kind: "finalizing"; court: CourtState }
  | { kind: "error"; message: string; recover: DisputePhase };

export interface UseDisputeFlowArgs {
  readonly escrowId: bigint;
  /** Listing snapshot stake (court + deterrence). Undefined when the listing
   *  read failed — `raise` is then unavailable. */
  readonly snapshotCourtCostWei?: bigint;
  readonly snapshotDeterrenceWei?: bigint;
  /** Bumped by the parent section's Refresh button. A change re-reads court
   *  state in place — but only while idle (`ready`/`error`), never mid-action,
   *  and without the loading flash — so the per-row dispute actions / progress
   *  don't lag the status badge the section refresh already updated. */
  readonly refreshNonce?: number;
}

export interface UseDisputeFlow {
  readonly phase: DisputePhase;
  readonly court: CourtState | null;
  /** Whether the connected wallet is this escrow's buyer. */
  readonly isBuyer: boolean;
  /** Whether the connected wallet is this escrow's seller (= publisher). */
  readonly isSeller: boolean;
  /** Connected + on a chain that can write (Sepolia). */
  readonly ready: boolean;
  readonly notReadyReason: string | null;
  refresh(): Promise<void>;
  /** Action methods resolve `true` on success so the caller can close its
   *  modal; on failure they leave the phase in `error` and resolve `false`. */
  raise(input: SubmitEvidenceInput): Promise<boolean>;
  appeal(): Promise<boolean>;
  submitEvidence(input: SubmitEvidenceInput): Promise<boolean>;
  /** Run whichever "anyone can call" terminator the current state allows. */
  finalizeTerminator(action: DisputeAction): Promise<boolean>;
  retry(): void;
}

function ensureLabel(p: EnsureStackPhase): string {
  switch (p.kind) {
    case "checking":
      return "Checking your burner…";
    case "registering":
      return "Registering your burner (confirm in wallet)…";
    case "funding":
      return "Topping up your burner for gas (confirm in wallet)…";
    case "deploying":
      return "Deploying your burner proxy…";
  }
}

function uploadLabel(p: EvidenceUploadPhase): string {
  switch (p) {
    case "signing":
      return "Signing evidence…";
    case "funding":
      return "Funding the upload (confirm in wallet)…";
    case "crediting":
      return "Waiting for upload credit…";
    case "uploading":
      return "Uploading evidence to Arweave…";
  }
}

const stakeLabel = (p: StakeOpPhase): string => {
  switch (p.kind) {
    // In-batch re-check of the stack the hook's own `ensureBurnerStack` call
    // already provisioned — normally flashes through `checking` only.
    case "provisioning":
      return ensureLabel({ kind: p.sub });
    case "simulating":
      return "Checking the appeal…";
    case "awaitingWallet":
      return "Confirm the appeal stake in your wallet…";
    case "broadcasting":
      return "Filing the appeal…";
  }
};

export function useDisputeFlow({
  escrowId,
  snapshotCourtCostWei,
  snapshotDeterrenceWei,
  refreshNonce,
}: UseDisputeFlowArgs): UseDisputeFlow {
  const client = useViem();
  const { wallet, address } = useWallet();
  const { chain } = useChain();
  const { burner, derive } = useBurner();
  const features = featuresFor(chain.id);

  const [phase, setPhase] = useState<DisputePhase>({ kind: "loading" });
  const phaseRef = useRef<DisputePhase>(phase);
  phaseRef.current = phase;

  // The court state to act on: the loaded `ready` state, or — when retrying
  // after a failure — the one stashed in the error's `recover`. In-flight
  // phases return null, which naturally blocks double-submits.
  const readyCourt = useCallback((): CourtState | null => {
    const cur = phaseRef.current;
    if (cur.kind === "ready") return cur.court;
    if (cur.kind === "error" && "court" in cur.recover) return cur.recover.court;
    return null;
  }, []);

  const getReadDeps = useCallback(
    (): Pick<PurchaseWriteDeps, "publicClient" | "chainId"> => ({
      publicClient: client as unknown as PublicClient,
      chainId: chain.id,
    }),
    [client, chain.id]
  );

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

  const ensureBurner = useCallback(async (): Promise<Burner> => {
    return burner ?? (await derive());
  }, [burner, derive]);

  const refresh = useCallback(async () => {
    try {
      const court = await readCourtState(escrowId, getReadDeps());
      setPhase({ kind: "ready", court });
    } catch (err) {
      setPhase({ kind: "error", message: friendlyDisputeError(err), recover: { kind: "loading" } });
    }
  }, [escrowId, getReadDeps]);

  // (Re)load court state whenever the escrow or chain identity changes.
  useEffect(() => {
    setPhase({ kind: "loading" });
    void refresh();
  }, [refresh]);

  // Mirror the parent section's Refresh (a `refreshNonce` bump) into this row's
  // court state, so external changes (jurors voting, a ruling landing, the
  // publisher appealing) surface alongside the status badge the section already
  // refreshed — instead of staying stale until a remount. `lastNonceRef` gates
  // on an *actual* nonce change: the initial mount is a no-op (the effect above
  // already loaded), and a `refresh`-identity change (chain switch — handled by
  // that effect) doesn't double-read here. Skip while an action is in flight so
  // we never clobber it, and re-read in place (no `loading` flash).
  const lastNonceRef = useRef(refreshNonce);
  useEffect(() => {
    if (lastNonceRef.current === refreshNonce) return;
    lastNonceRef.current = refreshNonce;
    const kind = phaseRef.current.kind;
    if (kind === "ready" || kind === "error") void refresh();
  }, [refreshNonce, refresh]);

  const fail = useCallback((err: unknown, court: CourtState) => {
    // Log the raw error so the real cause (e.g. Turbo's full upload-rejection
    // body) is recoverable from the console even though the UI shows the
    // friendly, masked message.
    console.error("[dispute] flow error:", err);
    setPhase({ kind: "error", message: friendlyDisputeError(err), recover: { kind: "ready", court } });
  }, []);

  const raise = useCallback(
    async (sub: SubmitEvidenceInput): Promise<boolean> => {
      const court = readyCourt();
      if (!court) return false;
      if (snapshotCourtCostWei === undefined || snapshotDeterrenceWei === undefined) {
        setPhase({
          kind: "error",
          message: "Listing details are unavailable — can't read the dispute stake.",
          recover: { kind: "ready", court },
        });
        return false;
      }
      const deps = getWriteDeps();
      if (!deps) return false;
      try {
        // Resolve the mandatory evidence URI exactly as `submitEvidence` does:
        // a pasted URI is used as-is; an upload is burner-funded and completes
        // BEFORE the wallet popup. The raise itself stays wallet-direct (value =
        // court + deterrence) — only the optional upload routes through the burner.
        let evidenceURI: string;
        if (sub.kind === "uri") {
          // Defence-in-depth: a bypassed/old modal could still hand us a
          // non-Arweave URI. Court evidence is Arweave-only — reject before the
          // on-chain write rather than persist a dead/unsafe link.
          if (!isPermawebUrl(sub.evidenceURI)) {
            setPhase({
              kind: "error",
              message: "Evidence must be an Arweave link (arweave.net or turbo-gateway.com).",
              recover: { kind: "ready", court },
            });
            return false;
          }
          evidenceURI = sub.evidenceURI;
        } else {
          setPhase({ kind: "onboarding", court, label: "Preparing your burner…" });
          const b = await ensureBurner();
          const uploadDeps: BurnerUploadDeps = { ...deps, burner: b };
          setPhase({ kind: "uploading", court, label: uploadLabel("signing") });
          const res = await uploadEvidenceArtifact(
            {
              fileBytes: sub.fileBytes,
              fileName: sub.fileName,
              contentType: sub.contentType,
              statement: sub.statement,
            },
            uploadDeps,
            (p) => setPhase((c) => (c.kind === "uploading" ? { ...c, label: uploadLabel(p) } : c))
          );
          evidenceURI = res.evidenceURI;
        }
        setPhase({ kind: "raising", court });
        await raiseDispute(
          { escrowId: court.escrowId, snapshotCourtCostWei, snapshotDeterrenceWei, evidenceURI },
          deps
        );
        await refresh();
        return true;
      } catch (err) {
        fail(err, court);
        return false;
      }
    },
    [
      readyCourt,
      getWriteDeps,
      snapshotCourtCostWei,
      snapshotDeterrenceWei,
      ensureBurner,
      refresh,
      fail,
    ]
  );

  const submitEvidence = useCallback(
    async (sub: SubmitEvidenceInput): Promise<boolean> => {
      const court = readyCourt();
      if (!court) return false;
      const deps = getWriteDeps();
      if (!deps) return false;
      try {
        let evidenceURI: string;
        if (sub.kind === "uri") {
          // Defence-in-depth (see `raise`): reject a non-Arweave URI before the
          // on-chain write — court evidence is Arweave-only.
          if (!isPermawebUrl(sub.evidenceURI)) {
            setPhase({
              kind: "error",
              message: "Evidence must be an Arweave link (arweave.net or turbo-gateway.com).",
              recover: { kind: "ready", court },
            });
            return false;
          }
          evidenceURI = sub.evidenceURI;
        } else {
          setPhase({ kind: "onboarding", court, label: "Preparing your burner…" });
          const b = await ensureBurner();
          const uploadDeps: BurnerUploadDeps = { ...deps, burner: b };
          setPhase({ kind: "uploading", court, label: uploadLabel("signing") });
          const res = await uploadEvidenceArtifact(
            {
              fileBytes: sub.fileBytes,
              fileName: sub.fileName,
              contentType: sub.contentType,
              statement: sub.statement,
            },
            uploadDeps,
            (p) =>
              setPhase((c) => (c.kind === "uploading" ? { ...c, label: uploadLabel(p) } : c))
          );
          evidenceURI = res.evidenceURI;
        }
        setPhase({ kind: "submittingEvidence", court });
        await submitEvidenceWrite({ escrowId: court.escrowId, evidenceURI }, deps);
        await refresh();
        return true;
      } catch (err) {
        fail(err, court);
        return false;
      }
    },
    [readyCourt, getWriteDeps, ensureBurner, refresh, fail]
  );

  const appeal = useCallback(async (): Promise<boolean> => {
    const court = readyCourt();
    if (!court || court.disputeId === null) return false;
    const deps = getWriteDeps();
    if (!deps) return false;
    // Majority verdict → loser pays the appeal cost; no-majority → free tie.
    const appealValueWei =
      court.status === ESCROW_STATUS.AwaitingFinalization
        ? appealValueFor("appealLoser", court.appealCostWei)
        : 0n;
    try {
      setPhase({ kind: "onboarding", court, label: ensureLabel({ kind: "checking" }) });
      const b = await ensureBurner();
      const { proxyAddr } = await ensureBurnerStack(
        { burner: b, walletClient: deps.walletClient, walletAddr: deps.walletAddr, walletChain: deps.walletChain, publicClient: deps.publicClient, chainId: deps.chainId },
        (p) => setPhase((c) => (c.kind === "onboarding" ? { ...c, label: ensureLabel(p) } : c))
      );
      const stakeDeps: StakeOpDeps = { ...deps, burner: b, proxyAddr };
      setPhase({ kind: "appealing", court, label: stakeLabel({ kind: "awaitingWallet" }) });
      await appealViaProxy(
        {
          escrowId: court.escrowId,
          appealValueWei,
          onPhase: (p) =>
            setPhase((c) => (c.kind === "appealing" ? { ...c, label: stakeLabel(p) } : c)),
        },
        stakeDeps
      );
      await refresh();
      return true;
    } catch (err) {
      fail(err, court);
      return false;
    }
  }, [readyCourt, getWriteDeps, ensureBurner, refresh, fail]);

  const finalizeTerminator = useCallback(
    async (action: DisputeAction): Promise<boolean> => {
      const court = readyCourt();
      if (!court) return false;
      const deps = getWriteDeps();
      if (!deps) return false;
      setPhase({ kind: "finalizing", court });
      try {
        if (action === "finalize") await finalizeIfAppealWindowClosed(court.escrowId, deps);
        else if (action === "fallback") await executeAppealFallback(court.escrowId, deps);
        else if (action === "triggerDefault") await triggerDefaultFinalization(court.escrowId, deps);
        else if (action === "claimPassedDeadline") await claimPassedDeadline(court.escrowId, deps);
        else if (action === "finalizeRuling") {
          // M2: realize the court verdict (requestFinalize → publicDecrypt →
          // finalize). `allVoted` skips `requestFinalize` (round already
          // decryptable). Needs a live dispute — `availableAction` only offers
          // this in `InDispute` with a `disputeId`.
          if (court.disputeId === null) throw new Error("No dispute to finalize.");
          await finalizeCourtRound(
            { disputeId: court.disputeId, round: court.appealRound, allVoted: court.votedThisRound >= 3 },
            deps
          );
        }
        await refresh();
        return true;
      } catch (err) {
        fail(err, court);
        return false;
      }
    },
    [readyCourt, getWriteDeps, refresh, fail]
  );

  // Dismissing an error re-reads court state rather than restoring the snapshot
  // captured at failure time. A failure caused by a state race (e.g. the window
  // closing mid-action) would otherwise keep re-offering the same now-invalid
  // action until a remount. `fail()`'s `recover` is still used for the error
  // message and the in-modal re-click path (which re-fails gracefully via the
  // contract guards + `friendlyDisputeError`, so no stale-state tx can land).
  const retry = useCallback(() => {
    if (phaseRef.current.kind !== "error") return;
    setPhase({ kind: "loading" });
    void refresh();
  }, [refresh]);

  const court =
    phase.kind === "loading" || phase.kind === "error"
      ? phase.kind === "error" && "court" in phase.recover
        ? phase.recover.court
        : null
      : phase.court;

  const isConnected = address !== null && wallet !== null;
  const isBuyer =
    !!court && !!address && court.buyer.toLowerCase() === (address as Address).toLowerCase();
  const isSeller =
    !!court && !!address && court.seller.toLowerCase() === (address as Address).toLowerCase();
  const ready = isConnected && features.fheWritesEnabled;
  const notReadyReason = !isConnected
    ? "Connect a wallet to manage this dispute."
    : !features.fheWritesEnabled
      ? `Disputes run on Sepolia — unavailable on ${features.label}. Switch to Sepolia (Testnet).`
      : null;

  return {
    phase,
    court,
    isBuyer,
    isSeller,
    ready,
    notReadyReason,
    refresh,
    raise,
    appeal,
    submitEvidence,
    finalizeTerminator,
    retry,
  };
}
