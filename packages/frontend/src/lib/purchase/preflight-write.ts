// Preflight for wallet-direct writes (dispute flow).
//
// A bare `walletClient.writeContract` carries no `gas`, so the wallet runs its
// own `eth_estimateGas`/simulation on its own RPC — on Sepolia that node is
// often lagging, which produced the flickering "transaction might be reverted"
// warning in the raise-dispute popup. This helper runs the preflight on OUR
// raced-transport `publicClient` instead:
//
//   (a) `simulateContract` — a genuine revert surfaces as a DECODED custom
//       error BEFORE the wallet popup, so `friendlyDisputeError` can name it
//       (the same `err.shortMessage` path a post-popup revert takes today);
//   (b) `estimateContractGas` → `gas = estimate * buffer` is sent explicitly,
//       so the wallet never needs its own estimate;
//   (c) a transport fault in (a)/(b) — OUR rpc hiccuping, not a revert — must
//       never block a legit tx: log, degrade to the flat `gasFallback`
//       ceiling, and still open the popup. Unused gas is refunded.

import { BaseError, ContractFunctionRevertedError } from "viem";
import type { Abi, Address, Chain, Hex, PublicClient, WalletClient } from "viem";

/** Multiplier (over 10) applied to a successful gas estimate before it is sent
 *  as the explicit `gas`. 120% is the common ecosystem headroom for state that
 *  may grow between estimate and inclusion. */
export const GAS_ESTIMATE_BUFFER_NUM = 12n;
export const GAS_ESTIMATE_BUFFER_DEN = 10n;

/** Higher headroom (140%) for FHEVM-ACL-heavy writes: `raiseDispute` performs
 *  three `FHE.allow` grants through the ACL contract, whose cold/warm storage
 *  profile is less stable under estimation than plain escrow writes. */
export const GAS_ESTIMATE_BUFFER_FHE_NUM = 14n;

// Flat ceilings used only when estimation degrades (transport fault on our
// rpc). Conservative upper bounds in the spirit of the publish-flow constants
// (`BURNER_EXECUTE_BATCH_GAS_LIMIT` etc.) — unused gas refunds.
/** `raiseDispute`: escrow transition + `createDispute` + FHE.allow ×3. */
export const RAISE_DISPUTE_GAS_FALLBACK = 1_500_000n;
/** Gate terminators (`finalizeIfAppealWindowClosed` / `executeAppealFallback` /
 *  `triggerDefaultFinalization` / `claimPassedDeadline`): settlement math +
 *  a handful of `pendingWithdrawals` credits. */
export const GATE_TERMINATOR_GAS_FALLBACK = 600_000n;
/** `submitEvidence`: emit-only (ERC-1497). */
export const SUBMIT_EVIDENCE_GAS_FALLBACK = 300_000n;
/** `JurorCourt.requestFinalize` / `finalize`: decryption bookkeeping +
 *  `FHE.checkSignatures` + `rule()` into the gate. */
export const FINALIZE_RULING_GAS_FALLBACK = 1_500_000n;

export interface PreflightWriteArgs {
  readonly address: Address;
  readonly abi: Abi;
  readonly functionName: string;
  readonly args: readonly unknown[];
  readonly value?: bigint;
  /** Flat gas ceiling used when estimation fails for a non-revert reason. */
  readonly gasFallback: bigint;
  /** Numerator of the estimate buffer (den = 10). Defaults to 12n (120%). */
  readonly gasBufferNum?: bigint;
}

/** Structural subset of `PurchaseWriteDeps` — every dispute-flow call site
 *  passes its existing deps object unchanged. */
export interface PreflightWriteDeps {
  readonly walletClient: WalletClient;
  readonly walletAddr: Address;
  readonly walletChain: Chain;
  readonly publicClient: PublicClient;
}

/** A revert (decoded custom error, require string, or empty revert data) —
 *  as opposed to a transport/rpc fault — anywhere in a viem error chain. */
function isRevert(err: unknown): boolean {
  return (
    err instanceof BaseError &&
    err.walk((e) => e instanceof ContractFunctionRevertedError) !== null
  );
}

/** Simulate + estimate on our `publicClient`, then send with an explicit
 *  buffered `gas`. Reverts are rethrown (the write must not proceed — the
 *  caller's error mapper names them pre-popup); transport faults degrade to
 *  `gasFallback` so our own rpc can never block a legit tx. */
export async function preflightWrite(
  params: PreflightWriteArgs,
  deps: PreflightWriteDeps
): Promise<Hex> {
  const base = {
    address: params.address,
    abi: params.abi,
    functionName: params.functionName,
    args: params.args,
    value: params.value,
    account: deps.walletAddr,
  } as const;

  // (a) Preflight simulate — rethrow reverts, tolerate rpc faults.
  try {
    await deps.publicClient.simulateContract(base);
  } catch (err) {
    if (isRevert(err)) throw err;
    console.warn("[preflight] simulate failed for a non-revert reason — proceeding", err);
  }

  // (b)/(c) Estimate → buffered gas, else the flat ceiling.
  let gas: bigint;
  try {
    const estimate = await deps.publicClient.estimateContractGas(base);
    const num = params.gasBufferNum ?? GAS_ESTIMATE_BUFFER_NUM;
    gas = (estimate * num) / GAS_ESTIMATE_BUFFER_DEN;
    // An estimate far below the known ceiling is more likely a degenerate
    // node answer than a real cost — take the ceiling (unused gas refunds).
    if (gas < params.gasFallback / 4n) gas = params.gasFallback;
  } catch (err) {
    if (isRevert(err)) throw err;
    console.warn("[preflight] gas estimate failed — using the flat ceiling", err);
    gas = params.gasFallback;
  }

  return deps.walletClient.writeContract({
    ...base,
    gas,
    chain: deps.walletChain,
  });
}
