// On-chain helpers for the M16.3 case suites.
//
// IMPORT-SAFETY: specs run Node-side under Playwright's esbuild transform,
// which resolves the *closest* tsconfig (`e2e/tsconfig.json`, no path aliases).
// So this module may import only modules that are self-contained or
// alias-free: `../src/contracts` (generated, zero imports) and
// `../src/lib/publish/stake` (zero imports). Anything reaching through the
// app's `@/` alias (escrow.ts, buy.ts, dispute.ts, …) would fail to resolve at
// runtime — hence the enums below are re-declared locally rather than imported.

import { expect } from "@playwright/test";
import type { Abi, Address, PublicClient, ReadContractReturnType } from "viem";
import { FHEListingsGate, JurorCourt, BurnerProxy, BurnerRegistry } from "../src/contracts";
import { WEI_PER_CENT } from "../src/lib/publish/stake";

export { FHEListingsGate, JurorCourt, BurnerProxy, BurnerRegistry };

/** Gate address + ABI — the surface every read/assert below hits. */
export const GATE = FHEListingsGate.address;
export const GATE_ABI = FHEListingsGate.abi;

// ── enums (mirrors of the on-chain sources; FE copies live behind `@/`) ──

/** `FHEListingsGate.Listing.status`. */
export const LISTING_STATUS = { Active: 0, Sold: 1, Delisted: 2 } as const;

/** `EscrowLib.Status` (verified order; same as `lib/purchase/escrow.ts`). */
export const ESCROW_STATUS = {
  AwaitingBuyerDecision: 0,
  Reviewed: 1,
  ChallengePeriodEnded: 2,
  InDispute: 3,
  AwaitingRetrial: 4,
  DisputeEndedBuyerWon: 5,
  DisputeEndedPublisherWon: 6,
  AwaitingFinalization: 7,
} as const;

/** `JurorCourt.CourtTier` — only `Small` is live in v1. */
export const COURT_TIER = { Small: 0, Medium: 1, Large: 2 } as const;

export const RATING_MIN = 0;
export const RATING_MAX = 10;

/** Doubly-linked-list sentinels read by `getListings(start, …)`. */
export const SENTINEL_UNSOLD = 0n; // main feed
export const SENTINEL_UNDERSTAKED = 3n; // under-staked (SR3) bucket

/** Wei a buyer forwards for a listing — `priceCentsUSD × WEI_PER_CENT`
 *  (mirrors `lib/purchase/buy.ts#costWeiFor`; wei-pinned, no Chainlink read). */
export function costWeiFor(priceCentsUSD: bigint): bigint {
  return priceCentsUSD <= 0n ? 0n : priceCentsUSD * WEI_PER_CENT;
}

// ── typed reads (the const ABI gives viem full return inference) ──

export type Listing = ReadContractReturnType<typeof FHEListingsGate.abi, "getListing">;
export type Escrow = ReadContractReturnType<typeof FHEListingsGate.abi, "getEscrow">;

export function getListing(pc: PublicClient, idx: bigint): Promise<Listing> {
  return pc.readContract({ address: GATE, abi: GATE_ABI, functionName: "getListing", args: [idx] });
}

export function getEscrow(pc: PublicClient, escrowId: bigint): Promise<Escrow> {
  return pc.readContract({
    address: GATE,
    abi: GATE_ABI,
    functionName: "getEscrow",
    args: [escrowId],
  });
}

export function getPendingBalance(pc: PublicClient, user: Address): Promise<bigint> {
  return pc.readContract({
    address: GATE,
    abi: GATE_ABI,
    functionName: "getPendingBalance",
    args: [user],
  });
}

/** On-chain `getListings` page cap — more reverts `CantFetchMoreListingsThan(20)`. */
const FETCH_PAGE = 20;
/** Linked-list node idx = listing idx + 4 (nodes 0–3 are the sentinels). */
const NODE_IDX_OFFSET = 4n;

/** One page of a sentinel feed, walking forward from `start` (exclusive). */
export async function getListingsFrom(
  pc: PublicClient,
  start: bigint,
  cnt = FETCH_PAGE,
): Promise<{ listings: readonly Listing[]; idxs: readonly bigint[] }> {
  const [listings, idxs] = await pc.readContract({
    address: GATE,
    abi: GATE_ABI,
    functionName: "getListings",
    args: [start, cnt, false],
  });
  return { listings, idxs };
}

/** The WHOLE feed under a sentinel, page-walking past the 20-item cap. The e2e
 *  stack accumulates listings across runs, and new listings link at the feed
 *  TAIL — a single page silently misses them once the feed exceeds 20
 *  (live-run-discovered: waitForNewIdx timed out on a successful publish). */
export async function getAllListingsFrom(
  pc: PublicClient,
  sentinel: bigint,
): Promise<{ listings: Listing[]; idxs: bigint[] }> {
  const listings: Listing[] = [];
  const idxs: bigint[] = [];
  let start = sentinel;
  for (let page = 0; page < 50; page++) {
    const res = await getListingsFrom(pc, start);
    listings.push(...res.listings);
    idxs.push(...res.idxs);
    if (res.idxs.length < FETCH_PAGE) return { listings, idxs };
    start = res.idxs[res.idxs.length - 1] + NODE_IDX_OFFSET; // last node, exclusive
  }
  return { listings, idxs };
}

/** Listing indices in a sentinel feed owned by `publisher` (the WALLET — the
 *  publisher field is sealed to the wallet by `_resolveWallet` at create). */
export async function idxsForPublisher(
  pc: PublicClient,
  publisher: Address,
  start: bigint,
): Promise<bigint[]> {
  const { listings, idxs } = await getAllListingsFrom(pc, start);
  const want = publisher.toLowerCase();
  return idxs.filter((_, i) => listings[i].publisher.toLowerCase() === want);
}

/** Whether `idx` is currently linked under `start`'s sentinel feed. */
export async function isInFeed(pc: PublicClient, start: bigint, idx: bigint): Promise<boolean> {
  const { idxs } = await getAllListingsFrom(pc, start);
  return idxs.includes(idx);
}

// ── event reads (indexed-arg filters; pass a `fromBlock` captured before the
//    action that emits them) ──

export function copyPurchasedLogs(
  pc: PublicClient,
  args: { buyer?: Address; listingIdx?: bigint },
  fromBlock: bigint,
) {
  return pc.getContractEvents({
    address: GATE,
    abi: GATE_ABI,
    eventName: "CopyPurchased",
    args,
    fromBlock,
  });
}

export function listingSoldLogs(pc: PublicClient, listingIdx: bigint, fromBlock: bigint) {
  return pc.getContractEvents({
    address: GATE,
    abi: GATE_ABI,
    eventName: "ListingSold",
    args: { listingIdx },
    fromBlock,
  });
}

export function listingDelistedLogs(pc: PublicClient, listingIdx: bigint, fromBlock: bigint) {
  return pc.getContractEvents({
    address: GATE,
    abi: GATE_ABI,
    eventName: "ListingDelisted",
    args: { listingIdx },
    fromBlock,
  });
}

export function stakeRefundedOnDelistLogs(
  pc: PublicClient,
  args: { listingIdx?: bigint; publisher?: Address },
  fromBlock: bigint,
) {
  return pc.getContractEvents({
    address: GATE,
    abi: GATE_ABI,
    eventName: "StakeRefundedOnDelist",
    args,
    fromBlock,
  });
}

export function stakeRefundedOnSoldOutLogs(
  pc: PublicClient,
  args: { listingIdx?: bigint; publisher?: Address },
  fromBlock: bigint,
) {
  return pc.getContractEvents({
    address: GATE,
    abi: GATE_ABI,
    eventName: "StakeRefundedOnSoldOut",
    args,
    fromBlock,
  });
}

export function metaEvidenceLogs(pc: PublicClient, fromBlock: bigint) {
  return pc.getContractEvents({
    address: GATE,
    abi: GATE_ABI,
    eventName: "MetaEvidence",
    fromBlock,
  });
}

// ── court-lifecycle events (M16.4) ──

/** ERC-1497 `Evidence` (gate) — `_party` is the submitting buyer/seller. */
export function evidenceLogs(pc: PublicClient, evidenceGroupID: bigint, fromBlock: bigint) {
  return pc.getContractEvents({
    address: GATE,
    abi: GATE_ABI,
    eventName: "Evidence",
    args: { _evidenceGroupID: evidenceGroupID },
    fromBlock,
  });
}

export function retrialTriggeredLogs(pc: PublicClient, escrowId: bigint, fromBlock: bigint) {
  return pc.getContractEvents({
    address: GATE,
    abi: GATE_ABI,
    eventName: "RetrialTriggered",
    args: { escrowId },
    fromBlock,
  });
}

export function defaultFinalizedLogs(pc: PublicClient, escrowId: bigint, fromBlock: bigint) {
  return pc.getContractEvents({
    address: GATE,
    abi: GATE_ABI,
    eventName: "DefaultFinalized",
    args: { escrowId },
    fromBlock,
  });
}

export function fallbackSettledLogs(pc: PublicClient, escrowId: bigint, fromBlock: bigint) {
  return pc.getContractEvents({
    address: GATE,
    abi: GATE_ABI,
    eventName: "FallbackSettled",
    args: { escrowId },
    fromBlock,
  });
}

/** `RulingExecuted(disputeID, ruling, round)` (court). */
export function rulingExecutedLogs(pc: PublicClient, disputeID: bigint, fromBlock: bigint) {
  return pc.getContractEvents({
    address: JurorCourt.address,
    abi: JurorCourt.abi,
    eventName: "RulingExecuted",
    args: { disputeID },
    fromBlock,
  });
}

// ── revert assertion (lifted from negatives.spec.ts for M16.4 reuse) ──

/** Assert an eth_call from `account` reverts with the named custom error.
 *  `simulateContract`: no gas, no state change; viem decodes the error name
 *  from the supplied ABI. Default target is the gate — pass `address`/`abi`
 *  for other contracts, or a merged ABI when the error is declared elsewhere
 *  (e.g. `UnsupportedTierInV1` lives on the JurorCourt and bubbles through
 *  `raiseDispute`). */
export async function expectRevert(
  pc: PublicClient,
  account: Address,
  call: {
    address?: Address;
    abi?: Abi;
    functionName: string;
    args: readonly unknown[];
    value?: bigint;
  },
  errorName: string,
): Promise<void> {
  await expect(
    pc.simulateContract({
      address: call.address ?? GATE,
      abi: call.abi ?? GATE_ABI,
      account,
      functionName: call.functionName as never,
      args: call.args as never,
      value: call.value,
    }),
  ).rejects.toThrow(new RegExp(errorName));
}

// ── time / polling helpers (short-window stack: deadlines are seconds away) ──

/** Latest block timestamp (seconds). */
export async function chainNow(pc: PublicClient): Promise<bigint> {
  const block = await pc.getBlock();
  return block.timestamp;
}

/** Poll the chain clock until it passes `tsSeconds` (or `timeoutMs` elapses).
 *  Used to cross the dispute / finality / appeal windows the stack ships.
 *  Default timeout is 180s: the 120/30/90 M16.4 stack's dispute window is 120s,
 *  and block discretization means a wait started right after the buy can't see
 *  the deadline pass within exactly 120s (the old default), so case 20's
 *  `claimPassedDeadline` wait flaked. Appeal/retrial-window callers pass their
 *  own explicit 180s. */
export async function waitForChainTimestamp(
  pc: PublicClient,
  tsSeconds: bigint | number,
  { timeoutMs = 180_000, pollMs = 3_000 }: { timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  const ts = BigInt(tsSeconds);
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if ((await chainNow(pc)) > ts) return;
    if (Date.now() > deadline) {
      throw new Error(`waitForChainTimestamp: chain clock never passed ${ts} within ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Poll until the head block reaches `target` (block-delta finality windows). */
export async function waitForBlockNumber(
  pc: PublicClient,
  target: bigint,
  { timeoutMs = 120_000, pollMs = 3_000 }: { timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if ((await pc.getBlockNumber()) >= target) return;
    if (Date.now() > deadline) {
      throw new Error(`waitForBlockNumber: head never reached ${target} within ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
