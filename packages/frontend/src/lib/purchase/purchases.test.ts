// Tests for findMyPurchases (B2 "all my purchases" enumeration).
//
// The publicClient is mocked: `getLogs` returns canned CopyPurchased logs;
// `getBlockNumber` resolves the head for the M21.0 chunked scan; `readContract`
// answers both the real `readEscrow` (getEscrow) and the inline getListing
// reads. No chain needed. `head` defaults to the sepolia floor so the scan
// produces exactly ONE window per call (the floor == fromBlock on sepolia),
// keeping the buyer-topic / floor assertions on `getLogs.mock.calls[0][0]`.

import { describe, expect, it, vi } from "vitest";
import type { PublicClient } from "viem";

import { findMyPurchases } from "./purchases";

const BUYER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const SEPOLIA = 11155111;

interface Log {
  args: { buyer: string; listingIdx: bigint; escrowId: bigint };
  blockNumber: bigint;
}

function log(listingIdx: bigint, escrowId: bigint, blockNumber: bigint): Log {
  return { args: { buyer: BUYER, listingIdx, escrowId }, blockNumber };
}

function makeClient(opts: {
  logs?: Log[];
  getLogsError?: boolean;
  /** Chain head for the chunked scan. Defaults to the sepolia floor → one window. */
  head?: bigint;
  /** listingIdx strings whose getListing read should reject. */
  listingFails?: Set<string>;
}): PublicClient {
  return {
    getBlockNumber: vi.fn(async () => opts.head ?? 10_966_036n),
    getLogs: vi.fn(async () => {
      if (opts.getLogsError) throw new Error("getLogs boom");
      return opts.logs ?? [];
    }),
    readContract: vi.fn(async (params: { functionName: string; args: readonly unknown[] }) => {
      const key = String(params.args[0]);
      if (params.functionName === "getEscrow") {
        return { status: 0, buyer: BUYER };
      }
      if (params.functionName === "getListing") {
        if (opts.listingFails?.has(key)) throw new Error("getListing reverted");
        return { title: `0x${"00".repeat(32)}`, exists: true };
      }
      throw new Error(`unexpected read ${params.functionName}`);
    }),
  } as unknown as PublicClient;
}

describe("findMyPurchases", () => {
  it("groups by listingIdx, dedups to the highest-block log, sorts by block desc", async () => {
    const logs = [
      log(5n, 100n, 10n),
      log(5n, 101n, 20n), // same listing 5, later block → escrow 101 wins
      log(7n, 200n, 25n), // listing 7, highest block → sorts FIRST
    ];
    const client = makeClient({ logs });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );

    expect(rows).toHaveLength(2);
    // Sorted by purchaseBlock desc.
    expect(rows[0].listingIdx).toBe(7n);
    expect(rows[0].purchaseBlock).toBe(25n);
    // Dedup kept the later block's escrow for listing 5.
    expect(rows[1].listingIdx).toBe(5n);
    expect(rows[1].escrowId).toBe(101n);
    expect(rows[1].purchaseBlock).toBe(20n);
    expect(rows[0].escrow).toBeDefined();
    expect(rows[0].listing).toBeDefined();
  });

  it("filters getLogs by the buyer topic and the per-chain floor", async () => {
    const client = makeClient({ logs: [] });
    await findMyPurchases({ walletAddr: BUYER }, { publicClient: client, chainId: SEPOLIA });
    const call = vi.mocked(client.getLogs).mock.calls[0][0] as {
      args: unknown;
      fromBlock: bigint;
    };
    expect(call.args).toEqual({ buyer: BUYER });
    expect(call.fromBlock).toBe(10_966_036n); // sepolia floor
  });

  it("uses fromBlock 0n on chains without a configured floor", async () => {
    // head 0n → a single [0n, 0n] window (the first window's fromBlock is what
    // we assert; without a low head, fromBlock 0n would fan out many windows).
    const client = makeClient({ logs: [], head: 0n });
    await findMyPurchases({ walletAddr: BUYER }, { publicClient: client, chainId: 1 });
    const call = vi.mocked(client.getLogs).mock.calls[0][0] as { fromBlock: bigint };
    expect(call.fromBlock).toBe(0n);
  });

  it("degrades a row's listing to undefined when getListing fails (escrow kept)", async () => {
    const client = makeClient({ logs: [log(9n, 300n, 5n)], listingFails: new Set(["9"]) });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].listing).toBeUndefined();
    expect(rows[0].escrow).toBeDefined();
  });

  it("returns an empty array when the wallet has no purchases", async () => {
    const client = makeClient({ logs: [] });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );
    expect(rows).toEqual([]);
  });

  it("throws when getLogs fails", async () => {
    const client = makeClient({ getLogsError: true });
    await expect(
      findMyPurchases({ walletAddr: BUYER }, { publicClient: client, chainId: SEPOLIA }),
    ).rejects.toThrow(/getLogs boom/);
  });
});
