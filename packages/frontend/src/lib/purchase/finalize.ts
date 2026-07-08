// Party-driven court finalization (M2 — final pre-release audit). Ports the e2e
// `finalizeRound` (`e2e/court.ts`) into the production buyer/seller surface so
// EITHER party can realize a court verdict from the UI. The v1 automation only
// *votes* — it is NOT a settlement keeper — and `requestFinalize` / `finalize`
// are permissionless `external` (only `castVote` is `{admin,ai1,ai2}`-gated), so
// a party must self-serve the finalize before the already-wired gate terminators
// (`finalize` / `fallback` / `triggerDefault`) can read the ruling.
//
// The round-trip is verbatim in shape with the e2e helper:
//   requestFinalize(disputeId)?  →  ballotOf ×3 ({admin, ai1, ai2} order)
//   →  instance.publicDecrypt(handles)  →  finalize(disputeId, clear, proof)
//   →  parseEventLogs("RulingExecuted").
// Three port adaptations vs. the e2e source:
//   (a) threads `PurchaseWriteDeps` (walletClient/publicClient) for the e2e
//       `pc`/`sender`;
//   (b) swaps the `/node` relayer SDK for the worker-dispatched `publicDecrypt`
//       (`publish/fhe.ts`, `/web` — runs in the FHE Web Worker in production);
//   (c) drops the e2e `waitForChainTimestamp` block-wait — `disputeId` / `round`
//       / the all-voted signal arrive from the already-read `CourtState`
//       (`votedThisRound === 3` ⇒ the in-`castVote` trigger already marked the
//       round decryptable, so `requestFinalize` is skipped; otherwise the
//       contract itself guards the still-open vote window).
// `publicDecrypt` needs no wallet signature → any party may drive it. Gated on
// `assertFheWritesEnabled` (Sepolia — the FHE SDK + relayer are Sepolia-only).
// Non-browser reference: `packages/contracts/tasks/lib/court.ts` `finalizeDispute`.

import { parseEventLogs } from "viem";
import type { Address, Hex } from "viem";

import { JurorCourt } from "@/contracts";
import { rpcUrlsFor } from "@/lib/chain-config";
import { assertFheWritesEnabled, publicDecrypt } from "@/lib/publish/fhe";

import type { PurchaseWriteDeps } from "./buy";
import { FINALIZE_RULING_GAS_FALLBACK, preflightWrite } from "./preflight-write";

/** The canonical fast-lane voter getters. `ballotOf` reads each juror's
 *  encrypted ballot handle in this exact order — it must match the tally
 *  encoding the `publicDecrypt` → `finalize` round-trip expects. */
const VOTER_GETTERS = ["admin", "ai1", "ai2"] as const;

export interface FinalizeCourtRoundArgs {
  readonly disputeId: bigint;
  /** The CURRENT appeal round (`CourtState.appealRound`) — `ballotOf` is keyed by it. */
  readonly round: number;
  /** `CourtState.votedThisRound === 3`: all three jurors voted, so the
   *  in-`castVote` trigger already marked the round decryptable and
   *  `requestFinalize` is skipped. */
  readonly allVoted: boolean;
}

/** Drive the permissionless finalize for a dispute's current round, returning
 *  the executed ruling (1 seller / 2 buyer / 0 no-majority), or `null` ruling if
 *  the `RulingExecuted` event was absent. Any funded wallet may call — the
 *  KMS-signed decryption proof, not a signature, authorizes `finalize`. */
export async function finalizeCourtRound(
  { disputeId, round, allVoted }: FinalizeCourtRoundArgs,
  deps: PurchaseWriteDeps
): Promise<{ ruling: number | null; round: number }> {
  assertFheWritesEnabled(deps.chainId);

  // (c) No block-wait. When fewer than three voted, close the round via the
  // permissionless `requestFinalize` so its ballots become publicly decryptable.
  // This is a plain on-chain tx (NO relayer), so it succeeds even during a
  // relayer outage — the outage instead hits `publicDecrypt` below. On a manual
  // RETRY after such an outage the round is already decryptable, so a second
  // `requestFinalize` is redundant and may revert; swallow that and proceed so
  // the retry actually finalizes (M-LOCK2). A genuinely-not-finalizable round
  // (state race — vote window still open, which `availableAction` normally gates
  // out) instead surfaces downstream as a `publicDecrypt` failure that
  // `friendlyDisputeError` maps to the relayer-retry copy.
  if (!allVoted) {
    try {
      // Preflight on our rpc: a retry-path `AlreadyDecryptable` revert now
      // surfaces at simulate time — caught by this same swallow, so the retry
      // proceeds to decrypt WITHOUT even opening a doomed popup (M-LOCK2).
      const requestHash = await preflightWrite(
        {
          address: JurorCourt.address,
          abi: JurorCourt.abi,
          functionName: "requestFinalize",
          args: [disputeId],
          gasFallback: FINALIZE_RULING_GAS_FALLBACK,
        },
        deps
      );
      await deps.publicClient.waitForTransactionReceipt({ hash: requestHash });
    } catch (err) {
      console.warn(
        "[finalize] requestFinalize failed — likely already requested on a prior attempt; proceeding to decrypt",
        err
      );
    }
  }

  // Read the fast-lane voter set on-chain (never hardcoded), then each juror's
  // ballot handle for the round.
  const voters = (await Promise.all(
    VOTER_GETTERS.map((functionName) =>
      deps.publicClient.readContract({
        address: JurorCourt.address,
        abi: JurorCourt.abi,
        functionName,
      })
    )
  )) as Address[];
  const handles = (await Promise.all(
    voters.map((juror) =>
      deps.publicClient.readContract({
        address: JurorCourt.address,
        abi: JurorCourt.abi,
        functionName: "ballotOf",
        args: [disputeId, round, juror],
      })
    )
  )) as Hex[];

  // (b) Worker-dispatched KMS public decryption (not the e2e `/node` SDK) —
  // returns the KMS-signed cleartext tally + proof, no wallet signature. Runs
  // in the FHE Web Worker like every other SDK op, so it reuses the worker's
  // deploy-stable SDK chunk and never blocks the main thread.
  const { abiEncodedClearValues, decryptionProof } = await publicDecrypt({
    handles,
    network: rpcUrlsFor(deps.chainId)[0],
    chainId: deps.chainId,
  });

  const finalizeHash = await preflightWrite(
    {
      address: JurorCourt.address,
      abi: JurorCourt.abi,
      functionName: "finalize",
      args: [disputeId, abiEncodedClearValues, decryptionProof],
      gasFallback: FINALIZE_RULING_GAS_FALLBACK,
    },
    deps
  );
  const receipt = await deps.publicClient.waitForTransactionReceipt({ hash: finalizeHash });
  const [executed] = parseEventLogs({
    abi: JurorCourt.abi,
    logs: receipt.logs,
    eventName: "RulingExecuted",
  });
  return {
    ruling: executed ? Number((executed.args as { ruling: number | bigint }).ruling) : null,
    round,
  };
}
