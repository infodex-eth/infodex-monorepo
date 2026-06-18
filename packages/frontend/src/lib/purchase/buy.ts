// Buyer-side purchase: price→wei + the `buyListing` call + `CopyPurchased` confirm.
//
// B1 (happy-path buy + receive). Counterpart to `src/lib/publish/`, but the
// buyer is WALLET-DIRECT — no burner, no proxy. The impure on-chain function
// here (`buyListing`) needs a connected wallet + Sepolia's FHEVM relayer and is
// exercised by the manual Sepolia flow / future M16 Playwright suite, not
// vitest. Only the pure helper (`costWeiFor`) is unit-tested.

import { parseEventLogs } from "viem";
import type { Address, Chain, Hex, PublicClient, WalletClient } from "viem";

import { FHEListingsGate } from "@/contracts";

/** Dependencies every purchase write needs. The buyer is wallet-direct, so —
 *  unlike the publisher's `StakeOpDeps` / `PreflightDeps` — there is NO burner
 *  and NO proxy: `walletClient` triggers the single popup, `publicClient` waits
 *  for the receipt and reads logs / blocks. */
export interface PurchaseWriteDeps {
  readonly walletClient: WalletClient;
  /** Explicit connected address — the wallet client resolves `.account` lazily. */
  readonly walletAddr: Address;
  /** Bound to `writeContract`'s `chain`. */
  readonly walletChain: Chain;
  readonly publicClient: PublicClient;
  readonly chainId: number;
}

/** Exact mirror of `FHEListingsGate.buyListing`:
 *  `costWei = priceCentsUSD * weiPerCent`. `weiPerCent` is the LIVE on-chain
 *  price (`weiPerCentFrom(ethPriceUsd8Dec())`, read via `lib/eth-price.ts`) —
 *  the contract recomputes `costWei` from the same storage value at execution
 *  time, so a stale frontend price would forward too little `value` and revert
 *  `InsufficientFunds`. Free listings (price 0) cost nothing regardless of
 *  price. The contract requires `msg.value >= costWei` and refunds any excess,
 *  so the UI forwards EXACTLY `costWei`. */
export function costWeiFor(priceCentsUSD: bigint, weiPerCent: bigint): bigint {
  if (priceCentsUSD <= 0n) return 0n;
  return priceCentsUSD * weiPerCent;
}

export interface BuyListingArgs {
  readonly listingIdx: bigint;
  readonly priceCentsUSD: bigint;
  /** Live `weiPerCent` for the `value` forwarded — must match the price the
   *  contract reads at execution time (see `costWeiFor`). */
  readonly weiPerCent: bigint;
  /** Buyer-demanded coverage floor (M-COVER slippage guard). `0n` opts into
   *  shared coverage — byte-identical to the pre-M-COVER flow (no floor, no
   *  `CoverageBelowFloor` revert). A positive floor reserves dedicated
   *  seller stake for THIS escrow or reverts `CoverageBelowFloor`. */
  readonly minCoverageWei: bigint;
}

export interface BuyListingResult {
  readonly txHash: Hex;
  readonly escrowId: bigint;
  /** `receipt.blockNumber` — the baseline the Safe/Hard finality wait counts from. */
  readonly purchaseBlock: bigint;
}

/** Buy a copy. One wallet prompt. Sends `buyListing` with the exact price, waits
 *  for the receipt, and reads `escrowId` from the `CopyPurchased` event (the
 *  non-indexed arg). Throws if the receipt carries no matching `CopyPurchased`
 *  log — the cold-reload `findMyPurchase` path can still recover the escrowId
 *  from chain in that case. */
export async function buyListing(
  args: BuyListingArgs,
  deps: PurchaseWriteDeps
): Promise<BuyListingResult> {
  const txHash = await deps.walletClient.writeContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "buyListing",
    // M22.3 added a `minCoverageWei` reserve-or-revert slippage floor; M22.7.0
    // threads the buyer's chosen floor here (`0n` = shared coverage,
    // byte-identical to pre-M-COVER — no floor demanded, no CoverageBelowFloor
    // revert). The caller surfaces CoverageBelowFloor as a slippage error.
    args: [args.listingIdx, args.minCoverageWei],
    value: costWeiFor(args.priceCentsUSD, args.weiPerCent),
    account: deps.walletAddr,
    chain: deps.walletChain,
  });
  const receipt = await deps.publicClient.waitForTransactionReceipt({ hash: txHash });
  const logs = parseEventLogs({
    abi: FHEListingsGate.abi,
    logs: receipt.logs,
    eventName: "CopyPurchased",
  });
  const mine = logs.find(
    (log) =>
      (log.args.buyer as Address).toLowerCase() === deps.walletAddr.toLowerCase() &&
      log.args.listingIdx === args.listingIdx
  );
  if (!mine) {
    throw new Error("buyListing: transaction confirmed but no CopyPurchased event was found");
  }
  return {
    txHash,
    escrowId: mine.args.escrowId as bigint,
    purchaseBlock: receipt.blockNumber,
  };
}
