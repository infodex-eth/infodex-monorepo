// Burner → wallet ETH sweep (M25.2 D1).
//
// The burner is a master-derived signer funded from the wallet to pay gas on
// proxy-routed publishing writes (create-listing, juror votes, stake top-ups).
// Leftover burner ETH previously had no exit — this sweeps it back to the wallet
// EOA so the funds aren't stranded.
//
// Off-chain EOA→EOA transfer (no contract path) that moves funds TOWARD the
// wallet — consistent with the wallet-only-payout invariant (it never routes a
// payout to a proxy/burner; the destination IS the wallet). The burner signs its
// OWN outbound transfer via `createBurnerBroadcaster`, so no proxy/walletClient
// is needed — the mirror image of the wallet→burner top-up in
// `lib/listings/manage.ts` (`executeBurnerBatch`).
//
// Impure + Sepolia-only (the burner only exists where `fheWritesEnabled`). Only
// the pure `computeBurnerSweepValue` wei-math is unit-tested.

import type { Address, Hex, PublicClient } from "viem";

import { createBurnerBroadcaster, type Burner } from "@/lib/burner";

/** Gas units for a plain EOA→EOA ETH transfer (no calldata) — the default the
 *  sweep estimates against, and the floor for the buffered estimate below. */
export const BURNER_WITHDRAW_GAS_LIMIT = 21000n;

/** Generous fallback gas when `estimateGas` fails transiently — covers a
 *  smart-contract wallet's `receive()` so a one-off RPC hiccup doesn't strand
 *  funds. A genuinely non-payable destination still reverts and is caught by the
 *  receipt-status check in `withdrawBurnerToWallet`. */
const BURNER_WITHDRAW_GAS_FALLBACK = 100_000n;

/** Sweep value = full balance minus a gas reserve, or `null` when the balance
 *  can't even cover the reserve (nothing to withdraw).
 *
 *  The reserve is `2× maxFeePerGas × gasLimit`. `createBurnerBroadcaster`
 *  re-reads `estimateFeesPerGas()` internally and locks its OWN `maxFeePerGas`,
 *  so a small fee bump between our read and its read could otherwise push the
 *  actual max gas cost above a 1× reserve and bounce the tx on insufficient
 *  funds. The dust left behind is a few µETH — negligible. */
export function computeBurnerSweepValue(
  balanceWei: bigint,
  maxFeePerGas: bigint,
  gasLimit: bigint = BURNER_WITHDRAW_GAS_LIMIT,
): bigint | null {
  const reserve = maxFeePerGas * gasLimit * 2n;
  return balanceWei > reserve ? balanceWei - reserve : null;
}

export interface WithdrawBurnerDeps {
  burner: Burner;
  publicClient: PublicClient;
  chainId: number;
  /** Destination — the connected wallet EOA. */
  walletAddr: Address;
}

/** Sweep the burner's full ETH balance (minus a gas reserve) to the wallet.
 *  Throws when the balance is too low to cover gas, when the on-chain transfer
 *  reverts, or when it doesn't confirm within the timeout. Resolves with the tx
 *  hash once the transfer is mined. Mirrors `withdrawFromEscrow` (broadcast →
 *  wait receipt), but burner-signed rather than wallet-direct.
 *
 *  Gas is ESTIMATED for the real transfer, not assumed to be 21000: a wallet
 *  that is itself a smart contract costs more to receive ETH, and a hardcoded
 *  21000 reverts out-of-gas — previously a SILENT no-op because the receipt
 *  status was never checked. Every step logs so a failure is diagnosable. */
export async function withdrawBurnerToWallet({
  burner,
  publicClient,
  chainId,
  walletAddr,
}: WithdrawBurnerDeps): Promise<Hex> {
  const balance = await publicClient.getBalance({ address: burner.address });
  const { maxFeePerGas } = await publicClient.estimateFeesPerGas();
  if (typeof maxFeePerGas !== "bigint") {
    throw new Error("withdrawBurnerToWallet: estimateFeesPerGas did not return EIP-1559 fees");
  }

  // Estimate the transfer's gas (+20% headroom) rather than assuming an EOA. A
  // contract-wallet destination needs more than 21000 to run its receive(); the
  // old hardcoded limit reverted there and the reverted receipt was swallowed as
  // success. Fall back to a generous default only on a transient estimate error.
  let gas: bigint;
  try {
    const estimated = await publicClient.estimateGas({
      account: burner.address,
      to: walletAddr,
      value: 1n,
    });
    gas = (estimated * 12n) / 10n;
  } catch (e) {
    console.warn("[burner-withdraw] gas estimate failed, using fallback", e);
    gas = BURNER_WITHDRAW_GAS_FALLBACK;
  }

  const value = computeBurnerSweepValue(balance, maxFeePerGas, gas);
  console.info(
    "[burner-withdraw] balance=%s wei, gas=%s, sweep value=%s wei → %s",
    balance.toString(),
    gas.toString(),
    value === null ? "null (below reserve)" : value.toString(),
    walletAddr,
  );
  if (value === null) {
    throw new Error("Burner balance too low to cover gas");
  }

  const broadcaster = await createBurnerBroadcaster({ burner, publicClient, chainId });
  const { hash } = await broadcaster.send({ to: walletAddr, value, data: "0x", gas });
  console.info("[burner-withdraw] broadcast tx %s — awaiting receipt", hash);

  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 90_000 });
  console.info("[burner-withdraw] receipt status=%s gasUsed=%s", receipt.status, receipt.gasUsed);
  if (receipt.status === "reverted") {
    throw new Error(
      "Withdrawal reverted on-chain. A smart-contract wallet may reject a plain ETH transfer — " +
        "try a regular (EOA) wallet as the destination.",
    );
  }
  return hash;
}
