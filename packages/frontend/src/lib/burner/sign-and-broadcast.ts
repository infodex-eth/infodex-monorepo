// Burner-signed EIP-1559 broadcast helper.
//
// Lifted out of `commitListing` (lib/publish/use-publish-flow.ts) so both
// the publish flow and `lib/listings/manage.ts`'s top-up / delist /
// relist paths reuse a single nonce-locked broadcast loop. The closure
// previously inlined inside `commitListing` re-reads the same nonce on
// every call when consumers go through viem's auto-nonce path — manual
// locking is the only path that works when the burner sends multiple
// txs back-to-back inside the same handler.
//
// Usage:
//
//   const broadcaster = await createBurnerBroadcaster({
//     burner, publicClient, chainId,
//   });
//   const { hash, serialized } = await broadcaster.send({
//     to, value, data, gas,
//   });
//
// `createBurnerBroadcaster` locks the nonce + reads EIP-1559 fees ONCE
// upfront; each `send()` increments the nonce in-closure. Unused gas
// refunds to the burner.

import type {
  Address,
  Hex,
  PublicClient,
  TransactionSerializableEIP1559,
} from "viem";

import type { Burner } from "./burner-signer";

export interface BurnerBroadcaster {
  /** Sign + broadcast a single EIP-1559 tx from the burner EOA. Bumps
   *  the locked nonce on success. */
  send(args: {
    to: Address;
    value: bigint;
    data: Hex;
    gas: bigint;
  }): Promise<{ hash: Hex; serialized: Hex }>;
}

/** Lock the burner's pending-nonce and EIP-1559 fees once, return a
 *  closure that signs + broadcasts subsequent txs against the locked
 *  values. Avoids viem's auto-nonce re-read between calls. */
export async function createBurnerBroadcaster({
  burner,
  publicClient,
  chainId,
}: {
  burner: Burner;
  publicClient: PublicClient;
  chainId: number;
}): Promise<BurnerBroadcaster> {
  const fees = await publicClient.estimateFeesPerGas();
  const { maxFeePerGas, maxPriorityFeePerGas } = fees;
  if (typeof maxFeePerGas !== "bigint" || typeof maxPriorityFeePerGas !== "bigint") {
    throw new Error(
      "createBurnerBroadcaster: publicClient.estimateFeesPerGas did not return EIP-1559 fees",
    );
  }

  let nonce = await publicClient.getTransactionCount({
    address: burner.address,
    blockTag: "pending",
  });

  return {
    async send(args) {
      const tx: TransactionSerializableEIP1559 = {
        type: "eip1559",
        chainId,
        to: args.to,
        value: args.value,
        data: args.data,
        gas: args.gas,
        maxFeePerGas,
        maxPriorityFeePerGas,
        nonce,
      };
      const serialized = await burner.account.signTransaction(tx);
      const hash = await publicClient.sendRawTransaction({ serializedTransaction: serialized });
      nonce++;
      return { hash, serialized };
    },
  };
}
