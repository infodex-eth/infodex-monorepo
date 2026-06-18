// Tests for findMyPurchases (B2 "all my purchases" enumeration, M21.2).
//
// The publicClient is mocked. The PRIMARY (getter) path answers
// `getBuyerPurchaseCount` / `getBuyerEscrows` / `getEscrow` (now carrying
// `itemIdx`) / `getListing` — no `getLogs`. The FALLBACK path is exercised by
// making the index getter throw an `isMissingGetter`-matching error: the code
// then chunked-scans `CopyPurchased` (mock `getLogs` + `getBlockNumber`). A
// transient (non-missing) getter error must rethrow, NOT silently scan.

import { describe, expect, it, vi } from "vitest";
import type { PublicClient } from "viem";

import { findMyPurchases } from "./purchases";

const BUYER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const SEPOLIA = 11155111;
const SEPOLIA_FLOOR = 11_077_733n; // COPY_PURCHASED_FROM_BLOCK[sepolia] (M22.6 deploy)

interface CopyLog {
  args: { buyer: string; listingIdx: bigint; escrowId: bigint };
  blockNumber: bigint;
}
function copyLog(listingIdx: bigint, escrowId: bigint, blockNumber: bigint): CopyLog {
  return { args: { buyer: BUYER, listingIdx, escrowId }, blockNumber };
}

interface ClientOpts {
  /** Getter path: the buyer's escrows in index order ({escrowId, itemIdx}). */
  escrows?: Array<{ escrowId: bigint; itemIdx: bigint }>;
  /** Force the index getter to throw — "missing" ⇒ isMissingGetter → fallback;
   *  "transient" ⇒ a non-missing fault that must rethrow. */
  indexError?: "missing" | "transient";
  /** Fallback path: canned CopyPurchased logs + chain head. */
  logs?: CopyLog[];
  head?: bigint;
  /** listingIdx strings whose getListing read should reject. */
  listingFails?: Set<string>;
}

function makeClient(opts: ClientOpts): PublicClient {
  const escrows = opts.escrows ?? [];
  const itemIdxByEscrow = new Map(escrows.map((e) => [e.escrowId.toString(), e.itemIdx]));
  return {
    getBlockNumber: vi.fn(async () => opts.head ?? SEPOLIA_FLOOR),
    getLogs: vi.fn(async () => opts.logs ?? []),
    readContract: vi.fn(async (params: { functionName: string; args: readonly unknown[] }) => {
      const { functionName, args } = params;
      if (functionName === "getBuyerPurchaseCount") {
        if (opts.indexError === "missing") {
          throw new Error('execution reverted: getBuyerPurchaseCount returned no data ("0x")');
        }
        if (opts.indexError === "transient") {
          throw new Error("HTTP request failed: 429 Too Many Requests");
        }
        return BigInt(escrows.length);
      }
      if (functionName === "getBuyerEscrows") {
        const start = Number(args[1] as bigint);
        const count = Number(args[2] as bigint);
        return escrows.slice(start, start + count).map((e) => e.escrowId);
      }
      if (functionName === "getEscrow") {
        const id = String(args[0]);
        return { status: 0, buyer: BUYER, itemIdx: itemIdxByEscrow.get(id) ?? 0n };
      }
      if (functionName === "getListing") {
        const key = String(args[0]);
        if (opts.listingFails?.has(key)) throw new Error("getListing reverted");
        return { title: `0x${"00".repeat(32)}`, exists: true };
      }
      throw new Error(`unexpected read ${functionName}`);
    }),
  } as unknown as PublicClient;
}

function readCalls(client: PublicClient) {
  return vi.mocked(client.readContract).mock.calls.map((c) => c[0]) as Array<{
    functionName: string;
    args: readonly unknown[];
  }>;
}

describe("findMyPurchases — getter path (per-buyer escrow index)", () => {
  it("groups by listing (itemIdx), keeps the most-recent escrow, sorts by escrowId desc, never scans", async () => {
    const client = makeClient({
      escrows: [
        { escrowId: 100n, itemIdx: 5n },
        { escrowId: 101n, itemIdx: 5n }, // same listing 5, higher escrowId wins
        { escrowId: 200n, itemIdx: 7n },
      ],
    });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );

    expect(rows).toHaveLength(2);
    // escrowId desc: listing 7 (200) first, listing 5 (101) second.
    expect(rows[0].listingIdx).toBe(7n);
    expect(rows[0].escrowId).toBe(200n);
    expect(rows[1].listingIdx).toBe(5n);
    expect(rows[1].escrowId).toBe(101n);
    expect(rows[0].escrow).toBeDefined();
    expect(rows[0].listing).toBeDefined();
    // The happy path is fully event-independent — no getLogs.
    expect(client.getLogs).not.toHaveBeenCalled();
    expect(client.getBlockNumber).not.toHaveBeenCalled();
  });

  it("pages getBuyerEscrows under the contract's 100-cap", async () => {
    const escrows = Array.from({ length: 150 }, (_, i) => ({
      escrowId: BigInt(i),
      itemIdx: BigInt(i),
    }));
    const client = makeClient({ escrows });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );

    expect(rows).toHaveLength(150);
    expect(rows[0].escrowId).toBe(149n); // sorted desc
    const pages = readCalls(client).filter((c) => c.functionName === "getBuyerEscrows");
    expect(pages).toHaveLength(2);
    expect(pages[0].args).toEqual([BUYER, 0n, 100n]);
    expect(pages[1].args).toEqual([BUYER, 100n, 50n]);
  });

  it("degrades a row's listing to undefined when getListing fails (escrow kept)", async () => {
    const client = makeClient({
      escrows: [{ escrowId: 300n, itemIdx: 9n }],
      listingFails: new Set(["9"]),
    });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].listing).toBeUndefined();
    expect(rows[0].escrow).toBeDefined();
  });

  it("returns [] when the wallet has no purchases (count 0) without paging or scanning", async () => {
    const client = makeClient({ escrows: [] });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );
    expect(rows).toEqual([]);
    expect(readCalls(client).some((c) => c.functionName === "getBuyerEscrows")).toBe(false);
    expect(client.getLogs).not.toHaveBeenCalled();
  });

  it("rethrows a transient index-read error instead of falling back to a scan", async () => {
    const client = makeClient({ indexError: "transient" });
    await expect(
      findMyPurchases({ walletAddr: BUYER }, { publicClient: client, chainId: SEPOLIA }),
    ).rejects.toThrow(/HTTP request failed/);
    expect(client.getLogs).not.toHaveBeenCalled();
  });
});

describe("findMyPurchases — chunked CopyPurchased fallback (getter absent)", () => {
  it("scans, groups by the event listingIdx, dedups to the highest-block log, sorts by escrowId desc", async () => {
    const client = makeClient({
      indexError: "missing",
      logs: [
        copyLog(5n, 100n, 10n),
        copyLog(5n, 101n, 20n), // later block → escrow 101 wins for listing 5
        copyLog(7n, 200n, 25n),
      ],
    });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );

    expect(client.getLogs).toHaveBeenCalled();
    expect(rows).toHaveLength(2);
    expect(rows[0].listingIdx).toBe(7n);
    expect(rows[0].escrowId).toBe(200n);
    expect(rows[1].listingIdx).toBe(5n);
    expect(rows[1].escrowId).toBe(101n);
  });

  it("filters the fallback getLogs by the buyer topic and the per-chain floor", async () => {
    const client = makeClient({ indexError: "missing", logs: [] });
    await findMyPurchases({ walletAddr: BUYER }, { publicClient: client, chainId: SEPOLIA });
    const call = vi.mocked(client.getLogs).mock.calls[0][0] as { args: unknown; fromBlock: bigint };
    expect(call.args).toEqual({ buyer: BUYER });
    expect(call.fromBlock).toBe(SEPOLIA_FLOOR);
  });

  it("uses fromBlock 0n in the fallback on chains without a configured floor", async () => {
    // head 0n → a single [0n, 0n] window (asserting the first window's fromBlock).
    const client = makeClient({ indexError: "missing", logs: [], head: 0n });
    await findMyPurchases({ walletAddr: BUYER }, { publicClient: client, chainId: 1 });
    const call = vi.mocked(client.getLogs).mock.calls[0][0] as { fromBlock: bigint };
    expect(call.fromBlock).toBe(0n);
  });
});
