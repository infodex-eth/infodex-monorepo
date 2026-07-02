// Upload phase (M14).
//
// After `commitListing` lands the on-chain `Listing.manifestId`, the four
// pre-signed ANS-104 data items still live only in the IDB row. M14 drives
// them through Turbo in spec order (`publicMd → privateEnc → metaEvidence →
// manifest`) and deletes the row on success.
//
// `runUploads` is the active-flow path used by `usePublishFlow` once
// crediting resolves; it assumes the burner has enough Turbo balance and
// performs the four uploads only. `resumeUpload` is the banner-click path
// used when the user closed the tab between commit and upload: it re-derives
// the credit state, re-POSTs `submitFundTransaction({ txId })` (idempotent),
// rebroadcasts the original top-up tx if it dropped from mempool, or builds
// + signs + broadcasts a fresh top-up tx when the preflight thought the
// burner already had enough credit but the balance reads otherwise now.
//
// `cost-charge skew`: a mid-stream failure leaves `status = "uploading"`. The
// banner picks it up; resuming may re-upload already-finished items (Turbo
// charges winc per upload), but the resulting Arweave ids are byte-identical
// so the gateway resolves either way. v1 accepts the worst-case 4× re-payment
// (≤ few cents) rather than tracking per-item progress.

import type { Address, Hex, PublicClient } from "viem";

import { createBurnerBroadcaster, type Burner } from "@/lib/burner";
import { errMessage } from "@/lib/fmt";

import {
  getById as getPendingUpload,
  update as updatePendingUpload,
  deletePending as deletePendingUpload,
  markStatus as markPendingUploadStatus,
  type PendingUpload,
} from "./pending-uploads";
import {
  buildTopUpTx,
  getBalance,
  getTurboPaymentWallet,
  submitFundTransaction,
  uploadDataItem,
  wincToWei,
} from "./turbo";

/** Polling cadence for the credit / mempool wait. Sepolia's Payment Service
 *  requires ≥5 confirmations (~60–90 s) before processing a top-up tx, then
 *  the balance update lands within a few seconds. */
const DEFAULT_POLL_MS = 5_000;
/** Every NUDGE_INTERVAL the resume loop re-POSTs `submitFundTransaction`
 *  (idempotent on the Payment Service side) to dislodge an unattributed
 *  top-up tx. M14 scope says "5 min, configurable". */
const DEFAULT_NUDGE_MS = 5 * 60 * 1_000;
/** Hard ceiling on the credit-poll wait. Genuine underfunding never clears the
 *  bar; bail with a recoverable error (the row stays `uploading`, so the banner
 *  / "Finish upload" can retry) rather than spin forever. */
const DEFAULT_MAX_CREDIT_WAIT_MS = 10 * 60 * 1_000;

let _pollIntervalMs = DEFAULT_POLL_MS;
let _nudgeIntervalMs = DEFAULT_NUDGE_MS;
let _maxCreditWaitMs = DEFAULT_MAX_CREDIT_WAIT_MS;

/** Test-only — shorten the credit-poll / submitFundTransaction-nudge cadence
 *  (and the max-wait ceiling) so vitest doesn't have to play tricks with
 *  `vi.useFakeTimers()`. Production callers never invoke this. */
export function _setIntervalsForTesting(opts: {
  pollMs?: number;
  nudgeMs?: number;
  maxWaitMs?: number;
}): void {
  if (opts.pollMs !== undefined) _pollIntervalMs = opts.pollMs;
  if (opts.nudgeMs !== undefined) _nudgeIntervalMs = opts.nudgeMs;
  if (opts.maxWaitMs !== undefined) _maxCreditWaitMs = opts.maxWaitMs;
}

export function _resetIntervalsForTesting(): void {
  _pollIntervalMs = DEFAULT_POLL_MS;
  _nudgeIntervalMs = DEFAULT_NUDGE_MS;
  _maxCreditWaitMs = DEFAULT_MAX_CREDIT_WAIT_MS;
}

/** Indices in the four-item spec order. Lets the status panel render
 *  `Uploading 2/4 (private file)` without leaking strings up the stack. */
export type WhichUpload = 1 | 2 | 3 | 4;

export type UploadPhase =
  | { kind: "checkingBalance" }
  | { kind: "submittingFundTx"; txId: Hex }
  | { kind: "rebroadcastingTopUp"; txId: Hex }
  | { kind: "buildingFreshTopUp" }
  | {
      kind: "creditingWait";
      expectedBalanceWinc: bigint;
      currentBalanceWinc?: bigint;
    }
  | { kind: "uploading"; which: WhichUpload };

export interface UploadResult {
  /** Base64url ANS-104 ids returned by Turbo. The manifest id matches
   *  `Listing.manifestId` (base64url form). */
  readonly publicMdId: string;
  readonly privateEncId: string;
  readonly metaEvidenceId: string;
  readonly manifestId: string;
}

export interface RunUploadsDeps {
  readonly burner: Burner;
  readonly chainId: number;
  /** Optional progress callback. Banner consumes this to render per-item
   *  progress; the active flow can pass through to its own phase state. */
  readonly onPhase?: (phase: UploadPhase) => void;
}

export interface ResumeUploadDeps extends RunUploadsDeps {
  readonly publicClient: PublicClient;
  /** Cancellation. Banner sets this to an `AbortController.signal` and
   *  aborts on row unmount. `runUploads` honours it between uploads. */
  readonly signal?: AbortSignal;
}

interface StoredFormArgs {
  readonly topUp: {
    readonly to: Address;
    readonly value: bigint;
    readonly data: Hex;
    readonly expectedBalanceWinc: bigint;
    /** UN-buffered upload cost in winc — the bar the credit wait exits on.
     *  Absent on legacy rows; `readFormArgs` back-fills it. */
    readonly costWinc: bigint;
  };
  readonly turboTopUpWei: bigint;
  readonly topUpTxId?: Hex;
  readonly topUpSignedTxBytes?: Hex;
}

function readFormArgs(row: PendingUpload): StoredFormArgs {
  const fa = row.formArgs as unknown as Partial<StoredFormArgs>;
  if (!fa || typeof fa !== "object" || !fa.topUp) {
    throw new Error(
      `upload: row ${JSON.stringify(row.id)} is missing formArgs.topUp — re-run preflight`,
    );
  }
  if (typeof fa.turboTopUpWei !== "bigint") {
    throw new Error(
      `upload: row ${JSON.stringify(row.id)} has non-bigint formArgs.turboTopUpWei`,
    );
  }
  // Legacy rows persisted before `costWinc` was added to the topUp shape.
  // `expectedBalanceWinc` is `ceil(cost * 1.1)`, so the inverse `* 10 / 11`
  // (floor) lands at or just below the true cost — the correct, slightly
  // conservative bar for the credit-wait exit. No store-version bump needed.
  if (typeof fa.topUp.costWinc !== "bigint") {
    return {
      ...fa,
      topUp: { ...fa.topUp, costWinc: (fa.topUp.expectedBalanceWinc * 10n) / 11n },
    } as StoredFormArgs;
  }
  return fa as StoredFormArgs;
}

/** Phrase inside `mapReadError`'s purged-row guidance that error renderers
 *  (`ErrorText` in `components/ui`) upgrade into a link to
 *  `/account/published`. The message itself must stay plain text — it travels
 *  as `Error.message` through `errMessage` into generic string state — so the
 *  link can only be attached at render time, keyed on this exact literal. */
export const PUBLISHED_LISTINGS_LINK_PHRASE = "your published listings";

/** WebKit's DOMException for a purged IDB-Blob backing file. Only legacy
 *  (pre-fix) rows store Blobs — see `SignedDataItemRefs` — so map the raw
 *  "The object can not be found here." into guidance toward the M15 recover
 *  flow (the row's `ivHex` lets it re-encrypt from a re-supplied file).
 *  Anything else passes through `errMessage` untouched. The regex tolerates
 *  WebKit's "can not"/"cannot" spelling drift; `name` is the primary signal. */
function mapReadError(err: unknown, which: WhichUpload): string {
  const name = (err as { name?: string })?.name;
  const message = (err as { message?: string })?.message ?? "";
  if (name === "NotFoundError" || /object can ?not be found/i.test(message)) {
    return `The browser purged this listing's saved upload data (item ${which}/4). Open ${PUBLISHED_LISTINGS_LINK_PHRASE} and use "Finish upload" to re-supply the original file and finish publishing.`;
  }
  return errMessage(err);
}

/** New rows persist signed data items as inline `Uint8Array`s; legacy rows
 *  persisted `Blob`s, whose WebKit backing store can vanish out from under
 *  the read (see `SignedDataItemRefs`). */
async function readStoredItem(
  item: Uint8Array | Blob,
  which: WhichUpload,
): Promise<Uint8Array> {
  if (item instanceof Uint8Array) return item;
  try {
    return new Uint8Array(await item.arrayBuffer());
  } catch (err) {
    throw new Error(mapReadError(err, which));
  }
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException("Upload aborted", "AbortError");
}

async function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) throw new DOMException("Upload aborted", "AbortError");
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException("Upload aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Stream the four signed data items in spec order. Flips `status` to
 *  `"uploading"` before the first call and deletes the row on success.
 *  Throws on the first failure; the row stays at `"uploading"` so the
 *  banner picks it up. */
export async function runUploads(
  { id }: { id: string },
  deps: RunUploadsDeps,
): Promise<UploadResult> {
  const { onPhase } = deps;
  const row = await getPendingUpload(id);
  if (!row) {
    throw new Error(`runUploads: no pending-upload row with id ${JSON.stringify(id)}`);
  }
  await markPendingUploadStatus(id, "uploading");

  const items: Array<{ which: WhichUpload; bytes: Uint8Array | Blob }> = [
    { which: 1, bytes: row.dataItems.publicMd },
    { which: 2, bytes: row.dataItems.privateEnc },
    { which: 3, bytes: row.dataItems.metaEvidence },
    { which: 4, bytes: row.dataItems.manifest },
  ];

  const ids: string[] = [];
  for (const item of items) {
    onPhase?.({ kind: "uploading", which: item.which });
    const signedBytes = await readStoredItem(item.bytes, item.which);
    const { id: uploadedId } = await uploadDataItem({ signedBytes });
    ids.push(uploadedId);
  }

  await deletePendingUpload(id);

  return {
    publicMdId: ids[0],
    privateEncId: ids[1],
    metaEvidenceId: ids[2],
    manifestId: ids[3],
  };
}

/** Re-derive the credit state for a `"committed"` / `"uploading"` row and
 *  drive the uploads. Handles four top-up sub-cases:
 *   - `costWinc === 0n` (free tier) → uploads directly, Payment Service
 *     never contacted
 *   - balance already ≥ target → uploads directly
 *   - `topUpTxId` set but balance below → submitFundTransaction nudge,
 *     rebroadcast `topUpSignedTxBytes` if the tx dropped from mempool, poll
 *   - `topUpTxId === undefined` (preflight thought balance sufficed) →
 *     build + sign + broadcast a fresh top-up tx, persist new ids, poll */
export async function resumeUpload(
  { id }: { id: string },
  deps: ResumeUploadDeps,
): Promise<UploadResult> {
  const { burner, chainId, publicClient, onPhase, signal } = deps;

  const row = await getPendingUpload(id);
  if (!row) {
    throw new Error(`resumeUpload: no pending-upload row with id ${JSON.stringify(id)}`);
  }
  if (row.status === "preflight") {
    throw new Error(
      `resumeUpload: row ${JSON.stringify(id)} is at status="preflight" — commit hasn't happened`,
    );
  }
  const fa = readFormArgs(row);
  const expectedBalanceWinc = fa.topUp.expectedBalanceWinc;
  // Fund toward the buffered target but gate the wait on the UN-buffered cost:
  // the credited balance lands a few winc short of the buffer (lossy
  // winc→wei→winc round-trip), yet still covers the real cost. Gating on the
  // buffer is what hard-locked rows at "X/X+1 winc". An already-stuck row
  // (credited ≈ buffer−1 ≥ cost) now skips the fund/poll block entirely and
  // goes straight to the uploads.
  const costWinc = fa.topUp.costWinc;

  checkAborted(signal);
  // costWinc === 0n ⇒ every item fit Turbo's free tier at preflight: no credit
  // is needed, so the Payment Service is deliberately never contacted — a
  // Payment-Service outage must not block resuming a free-tier row.
  if (costWinc > 0n) {
    onPhase?.({ kind: "checkingBalance" });
    let bal = await getBalance({
      burnerAddress: burner.address,
      burnerPrivateKeyHex: burner.privateKeyHex,
      chainId,
    });

    if (bal.winc < costWinc) {
      // Sub-case A: a top-up tx was broadcast at commit time. Nudge the
      // Payment Service and check the mempool.
      let effectiveTxId: Hex | undefined = fa.topUpTxId;
      let effectiveSignedBytes: Hex | undefined = fa.topUpSignedTxBytes;

      if (effectiveTxId === undefined) {
        // Sub-case B: preflight skipped the top-up but the balance has since
        // drained (e.g., the burner published a different listing in another
        // tab). Build + sign + broadcast a fresh top-up tx using the same
        // sizing as preflight.
        onPhase?.({ kind: "buildingFreshTopUp" });
        const deficit = expectedBalanceWinc - bal.winc;
        const amountWei = await wincToWei({
          winc: deficit,
          burnerPrivateKeyHex: burner.privateKeyHex,
          chainId,
        });
        const paymentWallet = await getTurboPaymentWallet({ chainId });
        const txFields = buildTopUpTx({
          amountWei,
          destinationAddress: burner.address,
          paymentWallet: paymentWallet.ethereum,
        });
        const broadcaster = await createBurnerBroadcaster({ burner, publicClient, chainId });
        const { hash, serialized } = await broadcaster.send({
          to: txFields.to,
          value: txFields.value,
          data: txFields.data,
          // Mirror the M12 gas-limit constant. Importing the publish-flow
          // module here would create a cycle (`use-publish-flow` imports this
          // file via the barrel), so duplicate the value rather than import.
          gas: 60_000n,
        });
        effectiveTxId = hash;
        effectiveSignedBytes = serialized;
        await updatePendingUpload(row.id, (existing) => ({
          ...existing,
          formArgs: {
            ...existing.formArgs,
            topUpTxId: hash,
            topUpSignedTxBytes: serialized,
          },
        }));
      } else {
        onPhase?.({ kind: "submittingFundTx", txId: effectiveTxId });
        await submitFundTransaction({
          txId: effectiveTxId,
          burnerPrivateKeyHex: burner.privateKeyHex,
          chainId,
        });
      }

      // Poll until balance clears the (un-buffered) cost bar, with periodic
      // nudges + mempool recovery. Bounded by `_maxCreditWaitMs` so genuine
      // underfunding throws (the row stays `uploading`, banner retries) instead
      // of spinning forever; the banner can also cancel sooner via `signal`.
      const startedAt = Date.now();
      let lastNudgeAt = startedAt;
      let mempoolCheckedAt = 0;
      while (bal.winc < costWinc) {
        if (Date.now() - startedAt >= _maxCreditWaitMs) {
          throw new Error(
            "Turbo credit didn't arrive within the time limit — the top-up may still be confirming. Resume again once it lands.",
          );
        }
        onPhase?.({
          kind: "creditingWait",
          expectedBalanceWinc,
          currentBalanceWinc: bal.winc,
        });
        await sleep(_pollIntervalMs, signal);

        // Mempool recovery: if the top-up tx isn't in the mempool or a
        // block, rebroadcast the original signed bytes. viem's
        // `getTransaction` throws when the tx is unknown — treat that as
        // "dropped" and rebroadcast. Once-per-resume to keep noise low.
        if (effectiveSignedBytes !== undefined && mempoolCheckedAt === 0) {
          mempoolCheckedAt = Date.now();
          try {
            await publicClient.getTransaction({ hash: effectiveTxId });
          } catch {
            onPhase?.({ kind: "rebroadcastingTopUp", txId: effectiveTxId });
            try {
              await publicClient.sendRawTransaction({
                serializedTransaction: effectiveSignedBytes,
              });
            } catch {
              // already-known is fine; any other failure surfaces on the
              // next poll iteration's getBalance error path.
            }
          }
        }

        // Nudge: re-POST submitFundTransaction every _nudgeIntervalMs.
        if (Date.now() - lastNudgeAt >= _nudgeIntervalMs) {
          lastNudgeAt = Date.now();
          try {
            await submitFundTransaction({
              txId: effectiveTxId,
              burnerPrivateKeyHex: burner.privateKeyHex,
              chainId,
            });
          } catch {
            // Idempotent; transient failures are recovered by the next nudge.
          }
        }

        try {
          bal = await getBalance({
            burnerAddress: burner.address,
            burnerPrivateKeyHex: burner.privateKeyHex,
            chainId,
          });
        } catch {
          // Transient Payment-Service hiccup — keep polling.
        }
      }
    }
  }

  return runUploads({ id }, { burner, chainId, onPhase });
}
