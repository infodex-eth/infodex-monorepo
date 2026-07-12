// Publisher stake controls (M13.1).
//
// Calldata builders + burner-signed broadcast plumbing for the three
// publisher-side stake operations introduced by the SR1/SR2 redesign:
//
//   1. `topUpStake(listingIdx)`      — raise stake on an active listing.
//   2. `delistListing(listingIdx)`   — close a listing, refund stake.
//   3. Bundled "re-list with different stake" (spec §3.2.1) —
//      `[delistListing(oldIdx), createListing(args){value: newStakeWei}]`
//      as a single `BurnerProxy.executeBatch` call. The proxy's
//      intermediate balance (from `delistListing`'s low-level `.call`
//      refund) plus optionally a wallet-popup top-up funds the inner
//      `createListing.msg.value`.
//
// Wallet-popup invariant:
//   - `topUp` / `delist` are silent (zero wallet popups) when the
//     burner has enough residual ETH to cover gas + any added stake.
//     `topUpListingStake` accepts the added stake via the outer
//     `executeBatch` `msg.value`; the burner forwards it.
//   - `relistWithDifferentStake` is silent when `newStake <= oldStake`
//     (proxy refund covers the new listing). When `newStake > oldStake`
//     the caller computes `walletTopUpWei` and one wallet popup tops
//     up the burner. Mirrors `commitListing`'s pay-from-wallet pattern.
//   - First-ever use on a deployment (burner unregistered / proxy code
//     missing): `executeBurnerBatch` provisions the stack via
//     `ensureBurnerStack`, which adds one register-and-fund popup (and,
//     worst case with an empty burner, a second gas top-up popup right
//     after). Once provisioned the invariant above applies unchanged.
//
// Callers ensure `featuresFor(chainId).fheWritesEnabled && burner !== null`
// before invoking — this lib does NOT re-gate the chain. Layer with
// `BurnerGate` (or its equivalent) at the component boundary.

import {
  BaseError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  type Abi,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";

import {
  BurnerProxy,
  DoublyLinkedListingsLib,
  EscrowLib,
  FHEListingsGate,
  JurorCourt,
  SettlementLib,
} from "@/contracts";
import {
  createBurnerBroadcaster,
  encodeExecuteBatch,
  ensureBurnerStack,
  type Burner,
  type EnsureStackPhase,
  type ProxyCall,
} from "@/lib/burner";

/** Gas ceiling for top-up / delist / relist `executeBatch`. Generous —
 *  matches the publish-flow ceiling so the same accounting works for
 *  both single-call and two-call batches. */
export const STAKE_BATCH_GAS_LIMIT = 1_500_000n;

/** Gas ceiling for the burner's standalone Turbo top-up tx, fired during the
 *  upload phase by `resumeUpload`'s fresh-top-up sub-case. The re-list wallet
 *  popup forwards this (plus `turboTopUpWei`) to the burner so the upload
 *  never needs a second prompt. Mirrors the publish flow's
 *  `BURNER_TOPUP_GAS_LIMIT`; duplicated rather than imported to avoid a cycle
 *  (`use-publish-flow` imports this module via the barrel). */
export const RELIST_TURBO_TOPUP_GAS_LIMIT = 60_000n;

/** Default safety buffer added to the wallet popup `value` when one is
 *  required. 0.001 ETH. Residual stays on the burner. */
export const DEFAULT_STAKE_WALLET_BUFFER_WEI = 1_000_000_000_000_000n;

/** Subset of `PreflightCreateListingArgs` used by the relist flow. The
 *  caller already has these from a prior `runPreflight` (e.g. when the
 *  publisher edited the listing form before opting to bundle the
 *  delist+create) — we don't recompute manifest/iv/FHE handles here. */
export interface ReListCreateArgs {
  readonly title: Hex;
  readonly priceCentsUSD: bigint;
  readonly copies: 0 | 1 | 2;
  readonly releaseStrategy: 0 | 1 | 2;
  readonly numCopies: bigint;
  readonly inputKeyCt: Hex;
  readonly inputProof: Hex;
  readonly iv: Hex;
  readonly manifestId: Hex;
  readonly metaEvidenceURI: string;
  readonly stakedWei: bigint;
}

export interface StakeOpDeps {
  readonly burner: Burner;
  readonly walletClient: WalletClient;
  readonly walletAddr: Address;
  readonly walletChain: Chain;
  readonly publicClient: PublicClient;
  readonly chainId: number;
  readonly proxyAddr: Address;
}

/** Coarse-grained progress callback shared by the three flows.
 *  `provisioning` mirrors `ensureBurnerStack`'s sub-phases (first use on a
 *  deployment only); `broadcasting` now spans broadcast *through mining*. */
export type StakeOpPhase =
  | { kind: "provisioning"; sub: EnsureStackPhase["kind"] }
  | { kind: "simulating" }
  | { kind: "awaitingWallet" }
  | { kind: "broadcasting"; walletTxHash?: Hex };

export interface StakeOpResult {
  /** Present only when a wallet popup was required. */
  readonly walletTxHash?: Hex;
  /** Always present. */
  readonly executeBatchTxHash: Hex;
}

/** Inner-call calldata builder: `topUpStake(listingIdx)`. */
export function encodeTopUpStakeCall({
  listingIdx,
  addedStakeWei,
}: {
  listingIdx: bigint;
  addedStakeWei: bigint;
}): ProxyCall {
  const data = encodeFunctionData({
    abi: FHEListingsGate.abi,
    functionName: "topUpStake",
    args: [listingIdx],
  });
  return {
    to: FHEListingsGate.address as Address,
    value: addedStakeWei,
    data,
  };
}

/** Inner-call calldata builder: `delistListing(listingIdx)`. */
export function encodeDelistListingCall({
  listingIdx,
}: {
  listingIdx: bigint;
}): ProxyCall {
  const data = encodeFunctionData({
    abi: FHEListingsGate.abi,
    functionName: "delistListing",
    args: [listingIdx],
  });
  return {
    to: FHEListingsGate.address as Address,
    value: 0n,
    data,
  };
}

/** Inner-call calldata builder: `createListing(...)`. Mirrors the
 *  positional tuple in `commitListing`. Caller passes `stakedWei` as
 *  the inner `value`. */
export function encodeCreateListingCall(args: ReListCreateArgs): ProxyCall {
  const data = encodeFunctionData({
    abi: FHEListingsGate.abi,
    functionName: "createListing",
    args: [
      args.title,
      args.priceCentsUSD,
      args.copies,
      args.releaseStrategy,
      args.numCopies,
      args.inputKeyCt,
      args.inputProof,
      args.iv,
      args.manifestId,
      args.metaEvidenceURI,
    ],
  });
  return {
    to: FHEListingsGate.address as Address,
    value: args.stakedWei,
    data,
  };
}

interface ExecuteBatchInput {
  readonly calls: readonly ProxyCall[];
  /** Outer `executeBatch` `msg.value`. The burner must hold this much
   *  ETH at broadcast time; callers ensure the wallet pop-up (if any)
   *  ran first. */
  readonly executeBatchValueWei: bigint;
  /** When > 0n, the burner can't cover `executeBatchValueWei + gas` on
   *  its own — do one wallet popup before broadcasting. Caller is
   *  responsible for computing this against the burner's live balance. */
  readonly walletTopUpWei?: bigint;
  readonly gas?: bigint;
  readonly onPhase?: (phase: StakeOpPhase) => void;
}

/** Merged ABI for the pre-broadcast `executeBatch` simulation. The proxy
 *  re-reverts with the inner callee's revert data verbatim, so appending the
 *  gate's error defs lets viem decode `NotPublisher` / `HasLiveEscrows` /
 *  `BurnerNotRegistered` / `NotCanonicalProxy` into a named custom error.
 *  The gate's externally-linked libraries declare their own errors, which the
 *  gate ABI does NOT inline — without their defs a bubbled lib revert
 *  surfaces as a raw selector (e.g. `ListingNodeWrongList` as `0x04cf796f`),
 *  so their ABIs are spread in too. */
const EXECUTE_BATCH_SIM_ABI = [
  ...BurnerProxy.abi,
  ...FHEListingsGate.abi,
  ...DoublyLinkedListingsLib.abi,
  ...EscrowLib.abi,
  ...SettlementLib.abi,
  ...JurorCourt.abi,
] as Abi;

/** A revert (decoded custom error, require string, or empty revert data) —
 *  as opposed to a transport/rpc fault — anywhere in a viem error chain.
 *  Duplicated from `lib/purchase/preflight-write.ts` rather than imported so
 *  `lib/listings` gains no `lib/purchase` edge (the same cycle-avoidance
 *  rationale as `RELIST_TURBO_TOPUP_GAS_LIMIT` above). */
function isRevert(err: unknown): boolean {
  return (
    err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError) !== null
  );
}

/** Run a single `BurnerProxy.executeBatch` from the burner EOA. When
 *  `walletTopUpWei > 0n`, do exactly one wallet popup that forwards
 *  raw value to the burner first; otherwise broadcast silently.
 *
 *  Guard rails, in order:
 *   1. `ensureBurnerStack` — a tx to a codeless proxy address SUCCEEDS as a
 *      plain transfer that ignores calldata, so neither the simulate nor the
 *      receipt check below can catch a missing stack (the silent-delist bug
 *      on a fresh deployment). Idempotent: 2 reads / 0 txs once provisioned.
 *      The appeal flow calls it once already — redundant there, but harmless.
 *   2. simulate — a genuine revert surfaces as a decoded custom error before
 *      anything is signed; transport faults on our rpc never block a legit tx.
 *   3. receipt await — resolve only once mined (callers refresh on resolve;
 *      a pre-mining refresh re-reads the old state), throwing on a reverted
 *      status since `broadcaster.send` resolves at mempool acceptance.
 *
 *  This is the shared composition target for `topUpListingStake`,
 *  `delistListing`, `relistWithDifferentStake`, and the dispute flow's
 *  `appealViaProxy`. Direct callers can use it too (e.g., a future
 *  multi-listing bulk delist). */
export async function executeBurnerBatch(
  input: ExecuteBatchInput,
  deps: StakeOpDeps,
): Promise<StakeOpResult> {
  const { calls, executeBatchValueWei } = input;
  const walletTopUpWei = input.walletTopUpWei ?? 0n;
  const gas = input.gas ?? STAKE_BATCH_GAS_LIMIT;
  const onPhase = input.onPhase ?? (() => undefined);
  const { burner, walletClient, walletAddr, walletChain, publicClient, chainId, proxyAddr } = deps;

  await ensureBurnerStack(deps, (p) => onPhase({ kind: "provisioning", sub: p.kind }));

  let walletTxHash: Hex | undefined;
  if (walletTopUpWei > 0n) {
    onPhase({ kind: "awaitingWallet" });
    walletTxHash = await walletClient.sendTransaction({
      account: walletAddr,
      chain: walletChain,
      to: burner.address,
      value: walletTopUpWei,
    });
    await publicClient.waitForTransactionReceipt({ hash: walletTxHash });
  }

  // After the top-up so a value-carrying batch simulates against a burner
  // that actually holds `executeBatchValueWei`.
  onPhase({ kind: "simulating" });
  try {
    await publicClient.simulateContract({
      account: burner.address,
      address: proxyAddr,
      abi: EXECUTE_BATCH_SIM_ABI,
      functionName: "executeBatch",
      args: [calls],
      value: executeBatchValueWei,
    });
  } catch (err) {
    if (isRevert(err)) throw err;
    console.warn("[manage] executeBatch simulate failed for a non-revert reason — proceeding", err);
  }

  const broadcaster = await createBurnerBroadcaster({ burner, publicClient, chainId });
  const data = encodeExecuteBatch({ calls });

  onPhase({ kind: "broadcasting", walletTxHash });
  const { hash: executeBatchTxHash } = await broadcaster.send({
    to: proxyAddr,
    value: executeBatchValueWei,
    data,
    gas,
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash: executeBatchTxHash });
  if (receipt.status === "reverted") {
    throw new Error(`The transaction reverted on-chain (${executeBatchTxHash}).`);
  }

  return { walletTxHash, executeBatchTxHash };
}

/** Top up an existing listing's stake. Silent path: zero wallet popups
 *  when the burner balance ≥ `addedStakeWei + gas ceiling`. */
export async function topUpListingStake(
  input: {
    readonly listingIdx: bigint;
    readonly addedStakeWei: bigint;
    /** Live burner balance in wei. The caller reads it from the public
     *  client; we don't re-read it here so the lib stays test-friendly. */
    readonly burnerBalanceWei: bigint;
    readonly maxFeePerGas: bigint;
    readonly walletBufferWei?: bigint;
    readonly onPhase?: (phase: StakeOpPhase) => void;
  },
  deps: StakeOpDeps,
): Promise<StakeOpResult> {
  const { listingIdx, addedStakeWei, burnerBalanceWei, maxFeePerGas } = input;
  const walletBufferWei = input.walletBufferWei ?? DEFAULT_STAKE_WALLET_BUFFER_WEI;

  const gasCeilingWei = maxFeePerGas * STAKE_BATCH_GAS_LIMIT;
  const required = addedStakeWei + gasCeilingWei;
  const walletTopUpWei =
    burnerBalanceWei >= required ? 0n : required - burnerBalanceWei + walletBufferWei;

  return executeBurnerBatch(
    {
      calls: [encodeTopUpStakeCall({ listingIdx, addedStakeWei })],
      executeBatchValueWei: addedStakeWei,
      walletTopUpWei,
      onPhase: input.onPhase,
    },
    deps,
  );
}

/** Delist an active listing and sweep the refund back to the wallet (M-LOCK1).
 *
 *  The contract refunds `stakedWei` to `msg.sender` (the proxy) per spec
 *  §3.1.3. For a STANDALONE delist there is no follow-on batch entry to consume
 *  that refund, so it previously stranded on the proxy — recoverable only
 *  through the bundled relist. This appends a final sweep entry that forwards
 *  the proxy's whole post-refund balance (`proxyBalanceWei + stakedWei`: the
 *  fresh refund PLUS anything stranded by an earlier standalone delist) to the
 *  WALLET, so every delisted stake terminates at the wallet (wallet-only-payout
 *  invariant) and nothing strands.
 *
 *  `stakedWei` (the refund) and `proxyBalanceWei` are read by the caller from
 *  bounded getters before the batch. The sweep value is fixed in calldata and
 *  `executeBatch` forwards it from the proxy's OWN balance (the refund funds
 *  it), so the outer `executeBatch.msg.value` stays 0n. */
export async function delistListing(
  input: {
    readonly listingIdx: bigint;
    /** Listing stake the contract refunds to the proxy — read fresh from a
     *  getter before delisting. */
    readonly stakedWei: bigint;
    /** Proxy ETH balance BEFORE the delist — folds any earlier-stranded refund
     *  into the same sweep so it, too, returns to the wallet. */
    readonly proxyBalanceWei: bigint;
    readonly burnerBalanceWei: bigint;
    readonly maxFeePerGas: bigint;
    readonly walletBufferWei?: bigint;
    readonly onPhase?: (phase: StakeOpPhase) => void;
  },
  deps: StakeOpDeps,
): Promise<StakeOpResult> {
  const { listingIdx, stakedWei, proxyBalanceWei, burnerBalanceWei, maxFeePerGas } = input;
  const walletBufferWei = input.walletBufferWei ?? DEFAULT_STAKE_WALLET_BUFFER_WEI;

  const gasCeilingWei = maxFeePerGas * STAKE_BATCH_GAS_LIMIT;
  const walletTopUpWei =
    burnerBalanceWei >= gasCeilingWei ? 0n : gasCeilingWei - burnerBalanceWei + walletBufferWei;

  // Sweep the proxy's whole post-refund balance to the wallet. Funded from the
  // proxy's own balance (the delist refund), so the outer executeBatch value
  // stays 0n. Skip the entry when there's nothing to return.
  const sweepValueWei = proxyBalanceWei + stakedWei;
  const calls: ProxyCall[] = [encodeDelistListingCall({ listingIdx })];
  if (sweepValueWei > 0n) {
    calls.push({ to: deps.walletAddr, value: sweepValueWei, data: "0x" });
  }

  return executeBurnerBatch(
    {
      calls,
      executeBatchValueWei: 0n,
      walletTopUpWei,
      onPhase: input.onPhase,
    },
    deps,
  );
}

/** Bundled delist + create (spec §3.2.1). Two inner calls in a single
 *  `executeBatch`. The outer `executeBatch.msg.value` covers the
 *  `newStakeWei - oldStakedWei` shortfall (or `0n` when the new stake
 *  is ≤ the old stake — the proxy's intermediate refund balance covers
 *  it fully). When the burner can't cover the shortfall + gas, one
 *  wallet popup tops it up. */
export async function relistWithDifferentStake(
  input: {
    readonly oldListingIdx: bigint;
    readonly oldStakedWei: bigint;
    readonly newCreateArgs: ReListCreateArgs;
    readonly burnerBalanceWei: bigint;
    readonly maxFeePerGas: bigint;
    /** Wei the burner must retain *after* the batch to self-fund its Turbo
     *  top-up during the upload phase (`resumeUpload`). Forwarded through the
     *  same wallet popup so re-list stays a single prompt. Pass
     *  `runPreflight`'s `PreflightOutput.turboTopUpWei`; `0n` (default) when
     *  the burner already holds enough Turbo credit. */
    readonly turboTopUpWei?: bigint;
    readonly walletBufferWei?: bigint;
    readonly onPhase?: (phase: StakeOpPhase) => void;
  },
  deps: StakeOpDeps,
): Promise<StakeOpResult> {
  const { oldListingIdx, oldStakedWei, newCreateArgs, burnerBalanceWei, maxFeePerGas } = input;
  const turboTopUpWei = input.turboTopUpWei ?? 0n;
  const walletBufferWei = input.walletBufferWei ?? DEFAULT_STAKE_WALLET_BUFFER_WEI;

  const newStakeWei = newCreateArgs.stakedWei;
  // The proxy's intermediate balance (from delistListing's refund)
  // covers `oldStakedWei` of the new listing's `msg.value`. The outer
  // executeBatch needs to forward the *shortfall* — anything in excess
  // of the refund — so:
  const executeBatchValueWei = newStakeWei > oldStakedWei ? newStakeWei - oldStakedWei : 0n;

  // The popup must leave the burner enough to (a) pay the batch gas + stake
  // shortfall and (b) self-fund the Turbo top-up tx the upload phase fires
  // (`resumeUpload`). (b) is forwarded to the burner but NOT into the
  // executeBatch value — it stays on the burner. Folding it in here keeps the
  // upload from needing a second wallet prompt, mirroring commitListing.
  const gasCeilingWei = maxFeePerGas * STAKE_BATCH_GAS_LIMIT;
  const turboTopUpGasCeilingWei = maxFeePerGas * RELIST_TURBO_TOPUP_GAS_LIMIT;
  const required =
    executeBatchValueWei + gasCeilingWei + turboTopUpWei + turboTopUpGasCeilingWei;
  const walletTopUpWei =
    burnerBalanceWei >= required ? 0n : required - burnerBalanceWei + walletBufferWei;

  const calls: ProxyCall[] = [
    encodeDelistListingCall({ listingIdx: oldListingIdx }),
    encodeCreateListingCall(newCreateArgs),
  ];

  return executeBurnerBatch(
    {
      calls,
      executeBatchValueWei,
      walletTopUpWei,
      onPhase: input.onPhase,
    },
    deps,
  );
}
