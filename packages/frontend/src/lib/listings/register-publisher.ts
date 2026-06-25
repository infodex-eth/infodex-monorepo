// Publisher self-registration (M25.2-fix).
//
// `getPublisherProfile` reverts `NotAPublisher` until a wallet has a publisher
// record. The record is normally created lazily on the first `createListing`,
// but a new user who wants to set up their profile (or just see a clean
// `/account/published` / `/user/:self`) BEFORE publishing can register up-front
// via `addSelfPublisher()`.
//
// WALLET-DIRECT, never proxy/burner-routed: `addSelfPublisher` keys the record on
// `msg.sender`, and `createListing` keys it on the wallet resolved from behind
// the burner proxy — calling this straight from the wallet registers that SAME
// key, so the two stay consistent (a later `createListing` just finds the record
// already there). Routing it through the proxy would wrongly register the proxy
// address. Mirrors `withdrawFromEscrow` (writeContract → wait receipt).
//
// Impure + Sepolia-only (writes need an FHE-enabled chain) — manual-e2e, not vitest.

import type { Hex } from "viem";

import { FHEListingsGate } from "@/contracts";
import type { PurchaseWriteDeps } from "@/lib/purchase/buy";

/** Register the connected wallet as a publisher. WALLET-DIRECT (`msg.sender =
 *  wallet`). Throws on a reverted receipt (e.g. `AlreadyAPublisher`). Resolves
 *  with the tx hash once mined. */
export async function registerSelfPublisher(deps: PurchaseWriteDeps): Promise<{ txHash: Hex }> {
  const txHash = await deps.walletClient.writeContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "addSelfPublisher",
    args: [],
    account: deps.walletAddr,
    chain: deps.walletChain,
  });
  const receipt = await deps.publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status === "reverted") {
    throw new Error("Registration reverted on-chain — you may already be registered.");
  }
  return { txHash };
}
