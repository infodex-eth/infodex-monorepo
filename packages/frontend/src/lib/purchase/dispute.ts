// Buyer-side dispute & appeal (B3).
//
// The court lifecycle the buyer drives: raise → submit evidence → follow the
// verdict → appeal → finalize. Built against the SR4/SR5 `{admin, ai1, ai2}`
// fast-lane; no Solidity changes. Two write tiers:
//
//   - WALLET-DIRECT (mirrors `buy.ts`): `raiseDispute`, the `submitEvidence`
//     write, and the "anyone can call" finalizers (`finalizeIfAppealWindowClosed`
//     / `executeAppealFallback` / `triggerDefaultFinalization`). One popup each.
//   - BURNER-ROUTED: the evidence ARTIFACT upload (funded burner Turbo balance,
//     `uploadEvidenceArtifact`) and the `appeal` write (`appealViaProxy` via
//     `BurnerProxy.executeBatch`, because `FHEListingsGate.appeal` resolves the
//     appellant through `_resolveWallet()` — a registered proxy is required).
//     The appellant (buyer OR publisher) onboards that proxy via
//     `ensureBurnerStack` (lib/burner).
//
// Pure helpers (`availableAction`, `canSubmitEvidence`, `disputeOutcomeLabel`,
// cost math) are unit-tested. The impure writes / reads run against a live
// chain and are covered by the manual Sepolia flow / M16.

import { encodeFunctionData, parseAbiItem, parseEventLogs } from "viem";
import type { Address, Hex } from "viem";

import { FHEListingsGate, JurorCourt } from "@/contracts";
import { errMessage } from "@/lib/fmt";
import {
  createBurnerBroadcaster,
  type Burner,
  type ProxyCall,
} from "@/lib/burner";
import {
  executeBurnerBatch,
  DEFAULT_STAKE_WALLET_BUFFER_WEI,
  STAKE_BATCH_GAS_LIMIT,
  type StakeOpDeps,
  type StakeOpPhase,
  type StakeOpResult,
} from "@/lib/listings/manage";
import {
  buildEvidence,
  buildTopUpTx,
  evidenceToBytes,
  getBalance,
  getCost,
  getTurboPaymentWallet,
  signSingleDataItem,
  submitFundTransaction,
  uploadDataItem,
  wincToWei,
  type Evidence,
} from "@/lib/publish";
import { fetchEvidence } from "@/lib/arweave/fetch";

import type { PurchaseWriteDeps } from "./buy";
import { COPY_PURCHASED_FROM_BLOCK, ESCROW_STATUS, readEscrow } from "./escrow";
import { getLogsChunked, isMissingGetter } from "./log-scan";
import {
  GAS_ESTIMATE_BUFFER_FHE_NUM,
  GATE_TERMINATOR_GAS_FALLBACK,
  RAISE_DISPUTE_GAS_FALLBACK,
  SUBMIT_EVIDENCE_GAS_FALLBACK,
  preflightWrite,
} from "./preflight-write";

/** v1 court tiers. Only `Small` is live on-chain — Medium/Large revert
 *  `UnsupportedTierInV1`, so every dispute/appeal the UI sends is `Small`. */
export const CourtTier = { Small: 0, Medium: 1, Large: 2 } as const;

/** Ruling codes from `IArbitrator.currentRuling`: 0 = no majority / undecided,
 *  1 = seller wins (buyer is the loser), 2 = buyer wins (publisher is loser). */
export const RULING = { None: 0, SellerWins: 1, BuyerWins: 2 } as const;

// ---------------------------------------------------------------------------
// Event ABI item — only the `Dispute` event survives, as the `findDisputeId`
// chunked-scan fallback (site 3). The former `JurorVoted` / `RulingExecuted` /
// `FallbackSettled` scans are replaced by the M21.1 getters (`disputes.votesCast`
// / `roundRuling` / `wasFallback`) and dropped outright (M21.2 sites 4–6).
// ---------------------------------------------------------------------------

const DISPUTE_EVENT = parseAbiItem(
  "event Dispute(address indexed _arbitrator, uint256 indexed _disputeID, uint256 _metaEvidenceID, uint256 _evidenceGroupID)"
);

// ERC-1497 evidence (emit-only — IArbitrable stores no evidence on-chain). The
// at-raise `Evidence` (M23.2) and any later `submitEvidence` share the INDEXED
// `_evidenceGroupID = escrowId`, so one escrow-scoped scan returns the full
// trail. Unlike `DISPUTE_EVENT` (whose group id is NOT indexed → filtered
// client-side), this is a server-side topic filter.
const EVIDENCE_EVENT = parseAbiItem(
  "event Evidence(address indexed _arbitrator, uint256 indexed _evidenceGroupID, address indexed _party, string _evidence)"
);

// ---------------------------------------------------------------------------
// Wallet-direct writes (no burner).
// ---------------------------------------------------------------------------

export interface RaiseDisputeArgs {
  readonly escrowId: bigint;
  /** From `getListing`: the buyer forwards `snapshotCourtCostWei +
   *  snapshotDeterrenceWei` (contract refunds any excess). */
  readonly snapshotCourtCostWei: bigint;
  readonly snapshotDeterrenceWei: bigint;
  /** ERC-1497 evidence URI for the at-raise `Evidence` emit (M23.2). REQUIRED
   *  and non-empty — the contract reverts `EmptyEvidence` otherwise. Resolved by
   *  `useDisputeFlow.raise` from the raise modal's upload-or-paste input (the
   *  same `SubmitEvidenceInput` resolution `submitEvidence` uses). */
  readonly evidenceURI: string;
}

/** Raise a dispute on the Small fast-lane. One wallet popup; waits the receipt
 *  and reads the `disputeId` from the `Dispute` event. The 3-arg M23.2 contract
 *  emits `Evidence(arbitrator, escrowId, buyer, evidenceURI)` atomically with
 *  `Dispute`, so the claim is on-chain in the same tx. */
export async function raiseDispute(
  args: RaiseDisputeArgs,
  deps: PurchaseWriteDeps
): Promise<{ txHash: Hex; disputeId: bigint | null }> {
  const value = args.snapshotCourtCostWei + args.snapshotDeterrenceWei;
  const txHash = await preflightWrite(
    {
      address: FHEListingsGate.address,
      abi: FHEListingsGate.abi,
      functionName: "raiseDispute",
      // 3-arg M23.2 raiseDispute: the non-empty `evidenceURI` (3rd positional arg,
      // before `value`) clears the `EmptyEvidence` require. `useDisputeFlow.raise`
      // guarantees it is non-empty (modal `canSubmit` gate + upload-or-paste).
      args: [args.escrowId, CourtTier.Small, args.evidenceURI],
      // Exact frozen snapshots — deterministic, and the contract refunds excess.
      value,
      gasFallback: RAISE_DISPUTE_GAS_FALLBACK,
      gasBufferNum: GAS_ESTIMATE_BUFFER_FHE_NUM,
    },
    deps
  );
  const receipt = await deps.publicClient.waitForTransactionReceipt({ hash: txHash });
  const logs = parseEventLogs({ abi: FHEListingsGate.abi, logs: receipt.logs, eventName: "Dispute" });
  const mine = logs.find((log) => (log.args._evidenceGroupID as bigint) === args.escrowId);
  return { txHash, disputeId: mine ? (mine.args._disputeID as bigint) : null };
}

/** Submit an ERC-1497 evidence URI. Wallet-direct — the contract only checks
 *  `msg.sender ∈ {buyer, seller}`. The URI is produced by
 *  `uploadEvidenceArtifact` (burner-funded) or pasted by the buyer. */
export async function submitEvidenceWrite(
  args: { escrowId: bigint; evidenceURI: string },
  deps: PurchaseWriteDeps
): Promise<{ txHash: Hex }> {
  const txHash = await preflightWrite(
    {
      address: FHEListingsGate.address,
      abi: FHEListingsGate.abi,
      functionName: "submitEvidence",
      args: [args.escrowId, args.evidenceURI],
      gasFallback: SUBMIT_EVIDENCE_GAS_FALLBACK,
    },
    deps
  );
  await deps.publicClient.waitForTransactionReceipt({ hash: txHash });
  return { txHash };
}

type AnyoneFn =
  | "finalizeIfAppealWindowClosed"
  | "executeAppealFallback"
  | "triggerDefaultFinalization"
  | "claimPassedDeadline";

/** The "callable by anyone" terminators all share `(escrowId)` and no return —
 *  one wallet-direct popup each. (`claimPassedDeadline` is permissionless too;
 *  the seller invokes it from the UI to settle a lapsed-window sale.) */
async function gateAnyoneWrite(
  functionName: AnyoneFn,
  escrowId: bigint,
  deps: PurchaseWriteDeps
): Promise<{ txHash: Hex }> {
  const txHash = await preflightWrite(
    {
      address: FHEListingsGate.address,
      abi: FHEListingsGate.abi,
      functionName,
      args: [escrowId],
      gasFallback: GATE_TERMINATOR_GAS_FALLBACK,
    },
    deps
  );
  await deps.publicClient.waitForTransactionReceipt({ hash: txHash });
  return { txHash };
}

/** Settle a majority verdict whose 24h appeal window has closed. */
export const finalizeIfAppealWindowClosed = (escrowId: bigint, deps: PurchaseWriteDeps) =>
  gateAnyoneWrite("finalizeIfAppealWindowClosed", escrowId, deps);

/** Round-2 no-majority terminus: 50/50 split, all court stakes refunded. */
export const executeAppealFallback = (escrowId: bigint, deps: PurchaseWriteDeps) =>
  gateAnyoneWrite("executeAppealFallback", escrowId, deps);

/** Round-0 tie abandoned: default-to-seller finalization. */
export const triggerDefaultFinalization = (escrowId: bigint, deps: PurchaseWriteDeps) =>
  gateAnyoneWrite("triggerDefaultFinalization", escrowId, deps);

/** Seller claims a sale whose buyer-decision window lapsed with no dispute (M1).
 *  Permissionless on-chain, but only the seller is ever offered it; the proceeds
 *  credit `pendingWithdrawals[seller]`, drained by the shipped `FundingSplit` →
 *  `withdrawFromEscrow` leg (no new payout path). Reverts if called before
 *  `disputeDeadline`, so `availableAction` gates on `nowSec >= disputeDeadline`. */
export const claimPassedDeadline = (escrowId: bigint, deps: PurchaseWriteDeps) =>
  gateAnyoneWrite("claimPassedDeadline", escrowId, deps);

// ---------------------------------------------------------------------------
// Appeal (burner-routed via BurnerProxy.executeBatch).
// ---------------------------------------------------------------------------

/** Inner `appeal(escrowId, Small)` call. `appealValueWei` is the stake the proxy
 *  forwards as `msg.value` — `JurorCourt.appealCost` (2×/4× courtCost) for a
 *  majority-loser appeal, `0n` for the buyer-only tie appeal. */
export function encodeAppealCall({
  escrowId,
  appealValueWei,
}: {
  escrowId: bigint;
  appealValueWei: bigint;
}): ProxyCall {
  return {
    to: FHEListingsGate.address as Address,
    value: appealValueWei,
    data: encodeFunctionData({
      abi: FHEListingsGate.abi,
      functionName: "appeal",
      args: [escrowId, CourtTier.Small],
    }),
  };
}

/** File an appeal via the appellant's `BurnerProxy.executeBatch` (the proxy must
 *  already exist — call `ensureBurnerStack` first). Role-neutral: the contract
 *  resolves the appellant through `_resolveWallet`, so BOTH the buyer (loser on a
 *  SellerWins majority / tie) and the publisher (loser on a BuyerWins majority)
 *  route their `appeal` through their own proxy — a wallet-direct appeal reverts
 *  `BurnerNotRegistered`. Sizes the wallet top-up like `topUpListingStake`:
 *  silent when the burner already covers `appealValueWei + gas`, otherwise one
 *  popup. */
export async function appealViaProxy(
  args: {
    escrowId: bigint;
    appealValueWei: bigint;
    walletBufferWei?: bigint;
    onPhase?: (phase: StakeOpPhase) => void;
  },
  deps: StakeOpDeps
): Promise<StakeOpResult> {
  const walletBufferWei = args.walletBufferWei ?? DEFAULT_STAKE_WALLET_BUFFER_WEI;

  const fees = await deps.publicClient.estimateFeesPerGas();
  const { maxFeePerGas } = fees;
  if (typeof maxFeePerGas !== "bigint") {
    throw new Error("appealViaProxy: estimateFeesPerGas did not return EIP-1559 fees");
  }
  const burnerBalanceWei = await deps.publicClient.getBalance({ address: deps.burner.address });
  const gasCeilingWei = maxFeePerGas * STAKE_BATCH_GAS_LIMIT;
  const required = args.appealValueWei + gasCeilingWei;
  const walletTopUpWei =
    burnerBalanceWei >= required ? 0n : required - burnerBalanceWei + walletBufferWei;

  return executeBurnerBatch(
    {
      calls: [encodeAppealCall({ escrowId: args.escrowId, appealValueWei: args.appealValueWei })],
      executeBatchValueWei: args.appealValueWei,
      walletTopUpWei,
      onPhase: args.onPhase,
    },
    deps
  );
}

// ---------------------------------------------------------------------------
// Evidence artifact upload (funded burner Turbo balance).
// ---------------------------------------------------------------------------

/** Gas ceiling for the burner's standalone Turbo top-up tx. Mirrors the publish
 *  flow's `BURNER_TOPUP_GAS_LIMIT`. */
const EVIDENCE_TURBO_TOPUP_GAS_LIMIT = 60_000n;
const TURBO_CREDIT_POLL_INTERVAL_MS = 5_000;
const TURBO_CREDIT_POLL_MAX_ATTEMPTS = 48; // ~4 minutes

export interface BurnerUploadDeps extends PurchaseWriteDeps {
  readonly burner: Burner;
}

export type EvidenceUploadPhase = "signing" | "funding" | "crediting" | "uploading";

export interface UploadEvidenceArgs {
  readonly fileBytes: Uint8Array;
  readonly fileName: string;
  readonly contentType: string;
  /** The buyer's free-text statement (the evidence JSON `description`). */
  readonly statement: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Top up the burner's Turbo balance to cover `neededWinc` (+10% headroom),
 *  funding the burner's L1 ETH from the wallet first when short. Only called
 *  when `getCost` > 0 — sub-free-tier evidence uploads need no funding. */
async function fundBurnerTurbo(
  neededWinc: bigint,
  deps: BurnerUploadDeps,
  onPhase: (p: EvidenceUploadPhase) => void
): Promise<void> {
  const burnerPrivateKeyHex = deps.burner.privateKeyHex;
  // Fund toward the buffered target but gate the exits on the UN-buffered
  // `neededWinc`: the credited balance lands a few winc short of the buffer
  // (lossy winc→wei→winc round-trip at Turbo's server rate), yet still covers
  // the real cost. Gating on `targetWinc` is what hard-locked the credit poll.
  // Mirrors the publish path (`publish/upload.ts`).
  const targetWinc = (neededWinc * 11n + 9n) / 10n;

  const { winc: balanceWinc } = await getBalance({
    burnerAddress: deps.burner.address,
    burnerPrivateKeyHex,
    chainId: deps.chainId,
  });
  if (balanceWinc >= neededWinc) return;

  const amountWei = await wincToWei({
    winc: targetWinc - balanceWinc,
    burnerPrivateKeyHex,
    chainId: deps.chainId,
  });

  onPhase("funding");
  const fees = await deps.publicClient.estimateFeesPerGas();
  const { maxFeePerGas } = fees;
  if (typeof maxFeePerGas !== "bigint") {
    throw new Error("fundBurnerTurbo: estimateFeesPerGas did not return EIP-1559 fees");
  }
  const topUpGasWei = maxFeePerGas * EVIDENCE_TURBO_TOPUP_GAS_LIMIT;
  const burnerEthWei = await deps.publicClient.getBalance({ address: deps.burner.address });
  const requiredEthWei = amountWei + topUpGasWei;
  if (burnerEthWei < requiredEthWei) {
    const fundHash = await deps.walletClient.sendTransaction({
      account: deps.walletAddr,
      chain: deps.walletChain,
      to: deps.burner.address,
      value: requiredEthWei - burnerEthWei + DEFAULT_STAKE_WALLET_BUFFER_WEI,
    });
    await deps.publicClient.waitForTransactionReceipt({ hash: fundHash });
  }

  const paymentWallet = await getTurboPaymentWallet({ chainId: deps.chainId });
  const topUp = buildTopUpTx({
    amountWei,
    destinationAddress: deps.burner.address,
    paymentWallet: paymentWallet.ethereum,
  });
  const broadcaster = await createBurnerBroadcaster({
    burner: deps.burner,
    publicClient: deps.publicClient,
    chainId: deps.chainId,
  });
  const { hash } = await broadcaster.send({
    to: topUp.to,
    value: topUp.value,
    data: topUp.data,
    gas: EVIDENCE_TURBO_TOPUP_GAS_LIMIT,
  });
  await submitFundTransaction({ txId: hash, burnerPrivateKeyHex, chainId: deps.chainId });

  onPhase("crediting");
  for (let i = 0; i < TURBO_CREDIT_POLL_MAX_ATTEMPTS; i++) {
    const { winc } = await getBalance({
      burnerAddress: deps.burner.address,
      burnerPrivateKeyHex,
      chainId: deps.chainId,
    });
    if (winc >= neededWinc) return;
    await sleep(TURBO_CREDIT_POLL_INTERVAL_MS);
  }
  throw new Error(
    "Turbo credit didn't arrive in time — the top-up is on-chain; retry the upload shortly."
  );
}

/** Upload an evidence artifact + its ERC-1497 evidence JSON to Arweave via the
 *  burner's Turbo balance, returning the `evidenceURI` to pass to
 *  `submitEvidenceWrite`. Small evidence (< Turbo's ~100 KiB free tier) uploads
 *  with no *funding* popup; larger evidence triggers a one-popup burner top-up.
 *  (The burner-derive and the separate `submitEvidence` write are wallet
 *  interactions regardless — both happen outside this function.) */
export async function uploadEvidenceArtifact(
  args: UploadEvidenceArgs,
  deps: BurnerUploadDeps,
  onPhase: (p: EvidenceUploadPhase) => void = () => undefined
): Promise<{ evidenceURI: string; fileURI: string }> {
  const burnerPrivateKeyHex = deps.burner.privateKeyHex;
  const signer = deps.burner.ethereumSigner;

  onPhase("signing");
  const artifact = await signSingleDataItem({
    signer,
    data: args.fileBytes,
    contentType: args.contentType,
  });
  const fileURI = `https://arweave.net/${artifact.id}`;
  const evidenceItem = await signSingleDataItem({
    signer,
    data: evidenceToBytes(buildEvidence({ name: args.fileName, description: args.statement, fileURI })),
    contentType: "application/json",
  });
  const evidenceURI = `https://arweave.net/${evidenceItem.id}`;

  const { winc: costWinc } = await getCost({
    items: [{ byteCount: artifact.byteCount }, { byteCount: evidenceItem.byteCount }],
    burnerPrivateKeyHex,
    chainId: deps.chainId,
  });
  if (costWinc > 0n) {
    await fundBurnerTurbo(costWinc, deps, onPhase);
  }

  onPhase("uploading");
  await uploadDataItem({ signedBytes: artifact.signedBytes, label: "evidence-artifact" });
  await uploadDataItem({ signedBytes: evidenceItem.signedBytes, label: "evidence-json" });

  return { evidenceURI, fileURI };
}

// ---------------------------------------------------------------------------
// Court-state reads.
// ---------------------------------------------------------------------------

export interface RulingHistoryEntry {
  readonly round: number;
  readonly ruling: number;
}

export interface CourtState {
  readonly escrowId: bigint;
  readonly status: number;
  /** Unix seconds — the 24h raise window (only meaningful pre-dispute). */
  readonly disputeDeadline: number;
  /** Unix seconds — the 24h appeal/retrial window (post-verdict). */
  readonly retrialDeadline: number;
  /** Unix seconds — the current round's vote window (`disputes(id).voteDeadline`).
   *  0 when there's no live dispute. The party-driven finalize (M2) needs the
   *  round closed (or all three voted) before `requestFinalize`. */
  readonly voteDeadline: number;
  readonly buyer: Address;
  readonly seller: Address;
  readonly amountWei: bigint;
  readonly disputeId: bigint | null;
  /** 0 = undecided/no-majority, 1 = seller wins, 2 = buyer wins. */
  readonly currentRuling: number;
  /** 0 = original dispute, 1 = first appeal, 2 = second appeal. */
  readonly appealRound: number;
  /** `JurorCourt.appealCost` — the exact stake the next appeal needs (0 for a
   *  tie appeal). */
  readonly appealCostWei: bigint;
  /** How many of {admin, ai1, ai2} have voted in the CURRENT round. The vote
   *  direction is FHE-encrypted and never observable pre-ruling. */
  readonly votedThisRound: number;
  /** Decrypted per-round outcomes (post-`RulingExecuted` only). */
  readonly rulingHistory: readonly RulingHistoryEntry[];
  /** True once `executeAppealFallback` ran — the status reads
   *  `DisputeEndedPublisherWon` but it's actually a 50/50 split. */
  readonly isFallback: boolean;
}

/** Recover the `disputeId` for an escrow via the on-chain `escrowDispute`
 *  reverse index (M21.1; stored `disputeId+1`, `0` ⇒ none). Falls back to the
 *  chunked `Dispute`-event scan (M21.0) when the getter is absent (old deploy /
 *  wrong chain). One dispute per escrow. */
export async function findDisputeId(
  escrowId: bigint,
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<bigint | null> {
  try {
    const plusOne = await deps.publicClient.readContract({
      address: FHEListingsGate.address,
      abi: FHEListingsGate.abi,
      functionName: "escrowDispute",
      args: [escrowId],
    });
    return plusOne === 0n ? null : plusOne - 1n;
  } catch (err) {
    if (!isMissingGetter(err)) throw err;
    return findDisputeIdViaScan(escrowId, deps);
  }
}

/** Chunked `Dispute`-event fallback for `findDisputeId` — used only when
 *  `escrowDispute` is absent. `_evidenceGroupID` carries the escrowId but isn't
 *  indexed, so filter client-side; the first match wins. */
async function findDisputeIdViaScan(
  escrowId: bigint,
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<bigint | null> {
  const logs = await getLogsChunked(deps.publicClient, {
    address: FHEListingsGate.address,
    event: DISPUTE_EVENT,
    fromBlock: COPY_PURCHASED_FROM_BLOCK[deps.chainId] ?? 0n,
  });
  const match = logs.find((log) => (log.args._evidenceGroupID as bigint) === escrowId);
  return match ? (match.args._disputeID as bigint) : null;
}

/** Assemble everything the dispute UI renders for one escrow. All reads are
 *  on-chain getters (M21.2) batched into multicalls — no event scans on the
 *  happy path. */
export async function readCourtState(
  escrowId: bigint,
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<CourtState> {
  const escrow = await readEscrow(escrowId, deps);
  const status = Number(escrow.status);

  let disputeId: bigint | null = null;
  let currentRuling = 0;
  let appealRound = 0;
  let appealCostWei = 0n;
  let votedThisRound = 0;
  let voteDeadline = 0;
  let rulingHistory: RulingHistoryEntry[] = [];
  let isFallback = false;

  // InDispute(3) .. AwaitingFinalization(7) — every state that has a dispute.
  if (status >= ESCROW_STATUS.InDispute) {
    disputeId = await findDisputeId(escrowId, deps);
    if (disputeId !== null) {
      const did = disputeId;
      // One multicall: JurorCourt ruling/round/cost + the per-round vote count
      // and vote window (`disputes(id).votesCast` / `.voteDeadline`, site 4) +
      // the 50/50 fallback flag (`wasFallback`, site 6). viem flattens the
      // multi-output `disputes` getter to a positional array; after M22.0 dropped
      // the dead `numJurors` field the order is `[arbitrable, choices, fee,
      // voteDeadline(3), status, finalRuling, votesCast(6), tier, appealRound,
      // snapshotCourtCostWei]`.
      const [ruling, round, cost, disputeStruct, fallback] = await Promise.all([
        deps.publicClient.readContract({
          address: JurorCourt.address,
          abi: JurorCourt.abi,
          functionName: "currentRuling",
          args: [did],
        }),
        deps.publicClient.readContract({
          address: JurorCourt.address,
          abi: JurorCourt.abi,
          functionName: "getAppealRound",
          args: [did],
        }),
        deps.publicClient.readContract({
          address: JurorCourt.address,
          abi: JurorCourt.abi,
          functionName: "appealCost",
          args: [did, "0x"],
        }),
        deps.publicClient.readContract({
          address: JurorCourt.address,
          abi: JurorCourt.abi,
          functionName: "disputes",
          args: [did],
        }),
        deps.publicClient.readContract({
          address: FHEListingsGate.address,
          abi: FHEListingsGate.abi,
          functionName: "wasFallback",
          args: [escrowId],
        }),
      ]);
      currentRuling = Number(ruling);
      appealRound = Number(round);
      appealCostWei = cost as bigint;
      votedThisRound = Number(disputeStruct[6]); // votesCast (resets per round)
      voteDeadline = Number(disputeStruct[3]); // current round's vote window
      isFallback = fallback;

      // Per-round ruling history (site 5): `roundRuling(id, r)` for r =
      // 0..appealRound, stored `ruling+1` (0 ⇒ that round hasn't ruled yet →
      // dropped). Depends on appealRound, so it batches after the read above.
      const rulings = await Promise.all(
        Array.from({ length: appealRound + 1 }, (_, r) =>
          deps.publicClient.readContract({
            address: JurorCourt.address,
            abi: JurorCourt.abi,
            functionName: "roundRuling",
            args: [did, r],
          })
        )
      );
      rulingHistory = rulings
        .map((plusOne, r) => ({ round: r, plusOne }))
        .filter((e) => e.plusOne !== 0n)
        .map((e) => ({ round: e.round, ruling: Number(e.plusOne) - 1 }));
    }
  }

  return {
    escrowId,
    status,
    disputeDeadline: Number(escrow.disputeDeadline),
    retrialDeadline: Number(escrow.retrialDeadline),
    voteDeadline,
    buyer: escrow.buyer as Address,
    seller: escrow.seller as Address,
    amountWei: escrow.amount as bigint,
    disputeId,
    currentRuling,
    appealRound,
    appealCostWei,
    votedThisRound,
    rulingHistory,
    isFallback,
  };
}

export interface DisputeEvidenceEntry {
  /** The submitter (`msg.sender` at raise / `submitEvidence`) — buyer or seller. */
  readonly party: Address;
  /** The on-chain `evidenceURI` string — a pointer to the ERC-1497 evidence JSON. */
  readonly evidenceURI: string;
  readonly blockNumber: bigint;
  /** Resolved ERC-1497 evidence JSON, or `null` when the artifact fetch/parse
   *  failed (the row is kept with its raw `evidenceURI` either way). */
  readonly evidence: Evidence | null;
}

/** Read an escrow's full ERC-1497 evidence trail. Evidence is emit-only (M23.2 /
 *  IArbitrable: no on-chain storage or getter), so this is a BOUNDED scan per the
 *  Bounded-reads invariant — keyed on the INDEXED `_evidenceGroupID = escrowId`
 *  (a server-side filter), lower-bounded by the sale block
 *  (`buyerToBlockNumberAtSale`, falling back to the `COPY_PURCHASED_FROM_BLOCK`
 *  floor only when the getter is absent), chunked ≤9k via `getLogsChunked` —
 *  never `deployBlock → latest`. Deliberately OUT of `readCourtState`: the Arweave
 *  fetches are slow/failable, so each is resolved here and a per-item failure
 *  keeps the row (with its raw URI) instead of dropping it. Shared buyer +
 *  publisher surface. */
export async function readDisputeEvidence(
  escrowId: bigint,
  deps: Pick<PurchaseWriteDeps, "publicClient" | "chainId">
): Promise<DisputeEvidenceEntry[]> {
  const escrow = await readEscrow(escrowId, deps);
  const itemIdx = escrow.itemIdx as bigint;
  const buyer = escrow.buyer as Address;

  // Lower bound = the buyer's sale block (no evidence can predate the sale). The
  // floor fallback fires ONLY when the getter is missing (old deploy / wrong
  // chain), mirroring `findMyPurchase`'s `isMissingGetter` gate.
  let fromBlock: bigint;
  try {
    const saleBlock = await deps.publicClient.readContract({
      address: FHEListingsGate.address,
      abi: FHEListingsGate.abi,
      functionName: "buyerToBlockNumberAtSale",
      args: [itemIdx, buyer],
    });
    fromBlock = saleBlock as bigint;
  } catch (err) {
    if (!isMissingGetter(err)) throw err;
    fromBlock = COPY_PURCHASED_FROM_BLOCK[deps.chainId] ?? 0n;
  }

  const logs = await getLogsChunked(deps.publicClient, {
    address: FHEListingsGate.address,
    event: EVIDENCE_EVENT,
    args: { _evidenceGroupID: escrowId },
    fromBlock,
  });

  return Promise.all(
    logs.map(async (log) => {
      const party = log.args._party as Address;
      const evidenceURI = log.args._evidence as string;
      const blockNumber = log.blockNumber ?? 0n;
      let evidence: Evidence | null = null;
      try {
        evidence = await fetchEvidence(evidenceURI);
      } catch {
        // Tolerate a per-item fetch/parse failure — keep the row with its raw URI.
        evidence = null;
      }
      return { party, evidenceURI, blockNumber, evidence };
    })
  );
}

// ---------------------------------------------------------------------------
// Guard logic — "the UI never offers an action that would revert".
// ---------------------------------------------------------------------------

/** The single PRIMARY action available for an escrow. Evidence submission is a
 *  SECONDARY action handled by `canSubmitEvidence` (it coexists with several of
 *  these). */
export type DisputeAction =
  | "raise"
  | "appealLoser"
  | "appealTieBuyer"
  | "finalize"
  | "fallback"
  | "triggerDefault"
  | "claimPassedDeadline"
  | "finalizeRuling"
  | "none";

export interface AvailableActionInput {
  readonly status: number;
  readonly appealRound: number;
  readonly currentRuling: number;
  readonly nowSec: number;
  readonly disputeDeadline: number;
  readonly retrialDeadline: number;
  /** Current round's vote window (`CourtState.voteDeadline`). The InDispute
   *  finalize (M2) only opens once the round is finalizable — all three voted or
   *  this window has closed. */
  readonly voteDeadline: number;
  /** How many of {admin, ai1, ai2} voted this round (`CourtState.votedThisRound`). */
  readonly votedThisRound: number;
  /** Whether the connected wallet is `escrow.buyer`. */
  readonly isBuyer: boolean;
  /** Whether the connected wallet is `escrow.seller` (= the listing publisher,
   *  sealed at `createListing`). Mutually exclusive with `isBuyer`. */
  readonly isSeller: boolean;
}

/** Whether any appeal round remains. A dispute allows max 2 appeals = 3 rounds
 *  (`appealRound` 0,1,2); the terminal round (2) is final — `JurorCourt.appeal`
 *  reverts `AppealRoundsExhausted` at `appealRound >= 2`. Single source of truth
 *  shared by the `availableAction` CTA guard and the read-only `CourtProgress`
 *  window wording, so the button and the window copy can't drift (that drift is
 *  exactly what mislabeled a terminal-round finalization wait as an "appeal
 *  window"). */
export function canStillAppeal(appealRound: number): boolean {
  return appealRound < 2;
}

/** Pure derivation of the primary CTA. Encodes the SR4/SR5 contract guards so
 *  no offered action can revert (wrong role, closed/open window, exhausted
 *  rounds, winner-self-appeal, wrong appealRound for the terminator). */
export function availableAction(input: AvailableActionInput): DisputeAction {
  const {
    status,
    appealRound,
    currentRuling,
    nowSec,
    disputeDeadline,
    retrialDeadline,
    voteDeadline,
    votedThisRound,
    isBuyer,
    isSeller,
  } = input;
  const appealWindowOpen = nowSec <= retrialDeadline;
  const canAppeal = canStillAppeal(appealRound);

  switch (status) {
    case ESCROW_STATUS.AwaitingBuyerDecision:
      // Buyer may raise a dispute only while the decision window is open.
      if (isBuyer && nowSec < disputeDeadline) return "raise";
      // Seller may claim the escrowed payment once that window lapses with no
      // dispute (M1) — never before `disputeDeadline` (an early call reverts).
      // Buyer/seller branches stay mutually exclusive.
      if (isSeller && nowSec >= disputeDeadline) return "claimPassedDeadline";
      return "none";

    case ESCROW_STATUS.InDispute: {
      // The court round realizes its verdict here (M2). Offer the permissionless
      // requestFinalize → publicDecrypt → finalize once the round is finalizable:
      // all three jurors voted (the in-`castVote` trigger already marked it
      // decryptable, so requestFinalize is skipped) OR the vote window has closed
      // (requestFinalize then finalize). Before that, voting is live — only
      // evidence (secondary). Role-agnostic: finalize is permissionless.
      const roundFinalizable =
        votedThisRound >= 3 || (voteDeadline > 0 && nowSec >= voteDeadline);
      return roundFinalizable ? "finalizeRuling" : "none";
    }

    case ESCROW_STATUS.AwaitingFinalization:
      // A majority verdict (ruling 1 or 2) is in its 24h appeal window. Only the
      // LOSER of the round may appeal (`OnlyLosingPartyMayAppeal`); the winner
      // self-appealing would revert, so it is never offered.
      if (!appealWindowOpen) return "finalize";
      if (!canAppeal) return "none";
      // ruling 1 = seller wins → buyer is the loser and may appeal.
      // ruling 2 = buyer wins → publisher (= seller) is the loser, `loser =
      //   listing.publisher`, and may appeal (burner-routed, 2×/4× courtCost).
      if (currentRuling === RULING.SellerWins && isBuyer) return "appealLoser";
      if (currentRuling === RULING.BuyerWins && isSeller) return "appealLoser";
      return "none";

    case ESCROW_STATUS.AwaitingRetrial:
      // A no-majority round. Buyer-only free appeal while the window is open.
      if (appealWindowOpen) {
        return canAppeal && isBuyer ? "appealTieBuyer" : "none";
      }
      // Window closed without a further appeal. H3 / M22.2b widened the
      // `executeAppealFallback` round guard to "revert only when appealRound
      // == 0", so a round-1 OR round-2 abandonment routes to the same 50/50
      // body; round 0 stays owned by `triggerDefaultFinalization`.
      if (appealRound === 0) return "triggerDefault"; // round-0 tie abandoned → default
      return "fallback"; // round-1/2 no-majority → 50/50

    default:
      // Reviewed / ChallengePeriodEnded / DisputeEnded* — terminal, no action.
      return "none";
  }
}

/** Evidence is meaningful only while a dispute is live (any of the three active
 *  dispute statuses). The contract itself only gates on party identity, but the
 *  UI hides evidence outside an active dispute so it never reads as useful in a
 *  terminal/pre-dispute state. */
export function canSubmitEvidence(status: number): boolean {
  return (
    status === ESCROW_STATUS.InDispute ||
    status === ESCROW_STATUS.AwaitingRetrial ||
    status === ESCROW_STATUS.AwaitingFinalization
  );
}

/** The `appealValueWei` for the offered appeal: the contract's `appealCost`
 *  (2×/4× courtCost) for a majority-loser appeal, `0n` for the buyer tie
 *  appeal. (`appealCost` already returns 0 on the tie path, so this is belt +
 *  suspenders.) */
export function appealValueFor(action: DisputeAction, appealCostWei: bigint): bigint {
  return action === "appealLoser" ? appealCostWei : 0n;
}

/** The `CourtState`-derived inputs `isAbandonment` reads. `CourtState` is
 *  structurally assignable (it carries all four), so pass it directly. */
export interface AbandonmentInput {
  readonly status: number;
  readonly isFallback: boolean;
  readonly appealRound: number;
  readonly currentRuling: number;
}

/** Distinguish a buyer-ABANDONED round-0 dispute from a contested seller-win —
 *  both land the SAME terminal `DisputeEndedPublisherWon` status with
 *  `wasFallback = false`, so the status alone can't separate them (D5). The
 *  discriminator is the court's `currentRuling` (= `disputes(id).finalRuling`):
 *    - Abandonment: the round-0 vote reached NO majority (`finalize` set
 *      `finalRuling = 0`), the escrow went to `AwaitingRetrial`, the buyer let
 *      the retrial window lapse, and `triggerDefaultFinalization` (round-0 only)
 *      settled it publisher-won → `currentRuling === RULING.None`, `appealRound
 *      === 0`, NOT a fallback.
 *    - Contested seller-win: a `SellerWins` majority → `currentRuling ===
 *      RULING.SellerWins`.
 *  (Note: `rulingHistory` is NOT empty for an abandonment — `finalize` records
 *  the no-majority round as `roundRuling[0] = 1`, i.e. a "No majority" entry —
 *  so `currentRuling === None` is the reliable signal, not history length.)
 *  Like `isFallback`, this is only knowable from the fetched `CourtState`, so it
 *  is accurate post-expand (see `DisputeHistory`); the collapsed line can't claim
 *  it. The robust on-chain abandonment flag is deferred (needs a redeploy). */
export function isAbandonment(input: AbandonmentInput): boolean {
  return (
    input.status === ESCROW_STATUS.DisputeEndedPublisherWon &&
    !input.isFallback &&
    input.appealRound === 0 &&
    input.currentRuling === RULING.None
  );
}

/** Terminal-outcome label that disambiguates the 50/50 fallback (which lands in
 *  the `DisputeEndedPublisherWon` status) from a genuine publisher win, and —
 *  when `wasAbandoned` (from `isAbandonment`, post-expand only) — a buyer-
 *  abandoned default verdict from a contested seller-win (D5). Perspective-aware
 *  via `isBuyer`: the same terminal status reads "you were refunded" / "publisher
 *  won" for the buyer but "buyer was refunded" / "you won" for the publisher. The
 *  50/50 fallback copy is role-neutral; the abandonment copy names which party
 *  abandoned. */
export function disputeOutcomeLabel(
  status: number,
  isFallback: boolean,
  isBuyer: boolean,
  wasAbandoned = false
): string | null {
  if (status === ESCROW_STATUS.DisputeEndedBuyerWon) {
    return isBuyer ? "Dispute resolved — you were refunded" : "Dispute resolved — the buyer was refunded";
  }
  if (status === ESCROW_STATUS.DisputeEndedPublisherWon) {
    if (isFallback) return "Settled 50/50 — no majority after appeals";
    if (wasAbandoned) {
      return isBuyer
        ? "Publisher won by default — you abandoned the dispute"
        : "Publisher won by default — the buyer abandoned the dispute";
    }
    return isBuyer ? "Dispute resolved — publisher won" : "Dispute resolved — you won";
  }
  return null;
}

/** True for the two terminal dispute statuses (`DisputeEndedBuyerWon` /
 *  `DisputeEndedPublisherWon`) — the escrows whose dispute has settled, so the
 *  outcome + round/evidence history (`disputeOutcomeLabel` + `CourtProgress`)
 *  is final. Drives the resolved-dispute branch on both account surfaces (M24.4):
 *  the live-dispute path (`availableAction`) handles every non-terminal status. */
export function isResolvedDispute(status: number): boolean {
  return (
    status === ESCROW_STATUS.DisputeEndedBuyerWon ||
    status === ESCROW_STATUS.DisputeEndedPublisherWon
  );
}

// ---------------------------------------------------------------------------
// Error mapping.
// ---------------------------------------------------------------------------

/** Map a dispute/appeal/evidence revert to buyer-facing copy. Covers the SR4/SR5
 *  custom errors plus the burner-onboarding ones the appeal path can surface. */
export function friendlyDisputeError(err: unknown): string {
  const msg = errMessage(err);
  if (/user rejected|user denied|rejected the request|\b4001\b/i.test(msg)) {
    return "Transaction declined in your wallet.";
  }
  if (/OnlyLosingPartyMayAppeal/i.test(msg)) return "Only the losing side can appeal this verdict.";
  if (/OnlyBuyerCanAppealTie/i.test(msg)) return "Only the buyer can appeal a tied (no-majority) round.";
  if (/AppealWindowClosed/i.test(msg)) return "The appeal window has closed.";
  if (/AppealWindowStillOpen/i.test(msg)) {
    return "The appeal window is still open — you can finalize once it closes.";
  }
  if (/NotInAppealableState/i.test(msg)) return "This dispute isn't in an appealable state right now.";
  if (/InvalidAppealStake/i.test(msg)) {
    return "The appeal stake didn't match the required amount — refresh and retry.";
  }
  if (/AppealRoundsExhausted/i.test(msg)) {
    return "Appeals are exhausted (2 rounds max) — the verdict is final.";
  }
  if (/NotAtFallbackTrigger/i.test(msg)) return "The 50/50 fallback isn't available for this dispute yet.";
  if (/DefaultFinalizationOnlyIfNoDispute/i.test(msg)) {
    return "Default finalization only applies to an abandoned first-round dispute.";
  }
  if (/UnsupportedTierInV1/i.test(msg)) return "Only the Small court tier is available in v1.";
  if (/NotAParty/i.test(msg)) return "Only the buyer or seller of this escrow can submit evidence.";
  if (/Turbo upload\b|no valid data-item id|upload\.ardrive\.io/i.test(msg)) {
    return "Couldn't upload your evidence to Arweave — please retry in a moment.";
  }
  if (/BurnerNotRegistered/i.test(msg)) {
    return "Your burner isn't registered yet — finish burner setup and retry.";
  }
  if (/InvalidBurnerSignature|AlreadyRegistered|FundForwardFailed/i.test(msg)) {
    return "Burner setup failed — retry.";
  }
  if (/InsufficientFunds|insufficient funds/i.test(msg)) {
    return "Your wallet doesn't have enough ETH for the dispute stake + gas.";
  }
  // A failed lazy-chunk fetch (gateway hiccup / fresh-deploy propagation lag)
  // surfaces as a dynamic-import TypeError naming the SDK chunk (Chrome /
  // WebKit / Firefox wordings below). Nothing is on-chain at that point —
  // retrying simply re-fetches the module.
  if (
    /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module/i.test(
      msg
    )
  ) {
    return "Couldn't load the encryption module from the permaweb — a gateway hiccup. Retry in a moment.";
  }
  // The party-driven finalize (`finalizeRuling`) reveals the verdict through
  // Zama's decryption relayer (`publicDecrypt`). A relayer outage is transient
  // and finalizing is permissionless, so surface both — the fix is simply to
  // retry (M-LOCK2). No funds move while the escrow waits.
  if (
    /relayer|public[\s-]?decrypt|decryption (proof|service|relayer)|\bKMS\b|coprocessor/i.test(msg)
  ) {
    return (
      "The Zama decryption relayer is temporarily unavailable — it reveals the verdict so the " +
      "ruling can be finalized. Retry in a moment; finalizing is permissionless (anyone, including " +
      "a keeper, can drive it) and no funds are at risk while it waits."
    );
  }
  return msg;
}
