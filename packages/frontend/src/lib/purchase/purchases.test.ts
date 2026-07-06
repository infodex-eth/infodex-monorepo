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

import { COPY_PURCHASED_FROM_BLOCK, ESCROW_STATUS } from "./escrow";
import { findMyPurchases } from "./purchases";

const BUYER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const SEPOLIA = 11155111;
// The live per-chain floor, imported: the mocked heads below default to it, so
// a redeploy bumping the floor can't strand them beneath it (head < floor makes
// getLogsChunked return [] without calling getLogs — silently gutting the
// fallback-path asserts, as the M27 bump did to the old 11_091_094n literal).
const SEPOLIA_FLOOR = COPY_PURCHASED_FROM_BLOCK[SEPOLIA];

interface CopyLog {
  args: { buyer: string; listingIdx: bigint; escrowId: bigint };
  blockNumber: bigint;
}
function copyLog(listingIdx: bigint, escrowId: bigint, blockNumber: bigint): CopyLog {
  return { args: { buyer: BUYER, listingIdx, escrowId }, blockNumber };
}

interface ClientOpts {
  /** Getter path: the buyer's escrows in index order ({escrowId, itemIdx}).
   *  `status` defaults to 0 (AwaitingBuyerDecision) when omitted. */
  escrows?: Array<{ escrowId: bigint; itemIdx: bigint; status?: number }>;
  /** Force the index getter to throw — "missing" ⇒ isMissingGetter → fallback;
   *  "transient" ⇒ a non-missing fault that must rethrow. */
  indexError?: "missing" | "transient";
  /** Fallback path: canned CopyPurchased logs + chain head. */
  logs?: CopyLog[];
  head?: bigint;
  /** listingIdx strings whose getListing read should reject. */
  listingFails?: Set<string>;
  /** Per-escrowId `wasFallback` answers (default false when read). */
  wasFallback?: Record<string, boolean>;
  /** escrowId strings whose wasFallback read should reject. */
  wasFallbackFails?: Set<string>;
}

function makeClient(opts: ClientOpts): PublicClient {
  const escrows = opts.escrows ?? [];
  const itemIdxByEscrow = new Map(escrows.map((e) => [e.escrowId.toString(), e.itemIdx]));
  const statusByEscrow = new Map(escrows.map((e) => [e.escrowId.toString(), e.status ?? 0]));
  // Fallback path has no `escrows` config — its escrows come from CopyPurchased
  // logs. `escrow.itemIdx` equals the event `listingIdx` by construction on-chain,
  // so mirror that here (the scan path now groups by `escrow.itemIdx`).
  for (const log of opts.logs ?? []) {
    const id = log.args.escrowId.toString();
    if (!itemIdxByEscrow.has(id)) itemIdxByEscrow.set(id, log.args.listingIdx);
  }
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
        return { status: statusByEscrow.get(id) ?? 0, buyer: BUYER, itemIdx: itemIdxByEscrow.get(id) ?? 0n };
      }
      if (functionName === "getListing") {
        const key = String(args[0]);
        if (opts.listingFails?.has(key)) throw new Error("getListing reverted");
        return { title: `0x${"00".repeat(32)}`, exists: true };
      }
      if (functionName === "wasFallback") {
        const id = String(args[0]);
        if (opts.wasFallbackFails?.has(id)) throw new Error("wasFallback reverted");
        return opts.wasFallback?.[id] ?? false;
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

describe("findMyPurchases — concurrent still-disputed escrows (D8)", () => {
  it("surfaces an older still-disputed escrow alongside a newer re-buy on the same listing", async () => {
    // Infinite-copy listing 5: escrow 100 is InDispute; the buyer re-bought
    // (escrow 105, current). The disputed copy must NOT be collapsed away.
    const client = makeClient({
      escrows: [
        { escrowId: 100n, itemIdx: 5n, status: ESCROW_STATUS.InDispute },
        { escrowId: 105n, itemIdx: 5n, status: ESCROW_STATUS.AwaitingBuyerDecision },
      ],
    });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );

    expect(rows).toHaveLength(2);
    // Both rows are listing 5; sorted escrowId desc → current (105) then disputed (100).
    expect(rows.every((r) => r.listingIdx === 5n)).toBe(true);
    expect(rows[0].escrowId).toBe(105n);
    expect(rows[1].escrowId).toBe(100n);
    expect(Number(rows[1].escrow.status)).toBe(ESCROW_STATUS.InDispute);
  });

  it("keeps every concurrent live dispute (both rounds) plus the current purchase", async () => {
    const client = makeClient({
      escrows: [
        { escrowId: 100n, itemIdx: 5n, status: ESCROW_STATUS.InDispute },
        { escrowId: 101n, itemIdx: 5n, status: ESCROW_STATUS.AwaitingFinalization },
        { escrowId: 102n, itemIdx: 5n, status: ESCROW_STATUS.AwaitingBuyerDecision },
      ],
    });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );
    // current 102 + both still-disputed 101/100 = 3 rows.
    expect(rows.map((r) => r.escrowId)).toEqual([102n, 101n, 100n]);
  });

  it("still collapses an older RESOLVED/terminal escrow into the current row (no regression)", async () => {
    const client = makeClient({
      escrows: [
        { escrowId: 100n, itemIdx: 5n, status: ESCROW_STATUS.DisputeEndedPublisherWon },
        { escrowId: 105n, itemIdx: 5n, status: ESCROW_STATUS.AwaitingBuyerDecision },
      ],
    });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );
    // The terminal older escrow is NOT still-disputed → collapses; one row.
    expect(rows).toHaveLength(1);
    expect(rows[0].escrowId).toBe(105n);
  });

  it("collapses a single-escrow listing to one row", async () => {
    const client = makeClient({
      escrows: [{ escrowId: 100n, itemIdx: 5n, status: ESCROW_STATUS.Reviewed }],
    });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].escrowId).toBe(100n);
  });

  it("applies the same rule on the chunked-scan fallback path", async () => {
    // Getter absent → CopyPurchased scan drives WHICH escrowIds; `escrows` here is
    // just the getEscrow data table (status + itemIdx). Both copies must surface.
    const client = makeClient({
      indexError: "missing",
      logs: [copyLog(5n, 100n, 10n), copyLog(5n, 105n, 20n)],
      escrows: [
        { escrowId: 100n, itemIdx: 5n, status: ESCROW_STATUS.InDispute },
        { escrowId: 105n, itemIdx: 5n, status: ESCROW_STATUS.AwaitingBuyerDecision },
      ],
    });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );
    expect(client.getLogs).toHaveBeenCalled();
    expect(rows.map((r) => r.escrowId)).toEqual([105n, 100n]);
    expect(rows.every((r) => r.listingIdx === 5n)).toBe(true);
  });
});

describe("findMyPurchases — terminal-row wasFallback (50/50 badge discriminator)", () => {
  it("reads wasFallback ONLY for terminal-dispute rows and threads it onto the row", async () => {
    // A genuine 50/50 fallback lands the SAME status 6 as a publisher win —
    // `row.wasFallback` is the badge discriminator, and non-terminal rows must
    // never pay the extra read.
    const client = makeClient({
      escrows: [
        { escrowId: 100n, itemIdx: 5n, status: ESCROW_STATUS.DisputeEndedPublisherWon },
        { escrowId: 200n, itemIdx: 7n, status: ESCROW_STATUS.AwaitingBuyerDecision },
        { escrowId: 300n, itemIdx: 9n, status: ESCROW_STATUS.DisputeEndedBuyerWon },
      ],
      wasFallback: { "100": true },
    });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );

    const byId = new Map(rows.map((r) => [r.escrowId, r]));
    expect(byId.get(100n)?.wasFallback).toBe(true); // genuine 50/50
    expect(byId.get(300n)?.wasFallback).toBe(false); // buyer-won: read, false
    expect(byId.get(200n)?.wasFallback).toBeUndefined(); // non-terminal: never read
    const fallbackReads = readCalls(client).filter((c) => c.functionName === "wasFallback");
    expect(fallbackReads).toHaveLength(2);
    expect(fallbackReads.map((c) => c.args)).toEqual(expect.arrayContaining([[100n], [300n]]));
  });

  it("degrades a failed wasFallback read to undefined instead of failing the set", async () => {
    const client = makeClient({
      escrows: [{ escrowId: 100n, itemIdx: 5n, status: ESCROW_STATUS.DisputeEndedPublisherWon }],
      wasFallbackFails: new Set(["100"]),
    });
    const rows = await findMyPurchases(
      { walletAddr: BUYER },
      { publicClient: client, chainId: SEPOLIA },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].wasFallback).toBeUndefined();
  });
});
