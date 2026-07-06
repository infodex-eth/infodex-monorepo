// Tests for findListingEscrows (per-listing escrow enumeration, M24.7).
//
// The publicClient is mocked (mirrors `purchases.test.ts`). The PRIMARY (getter)
// path answers `getListingEscrowCount` / `getListingEscrows` / `getEscrow` — no
// `getLogs`. The FALLBACK path is exercised by making the index getter throw an
// `isMissingGetter`-matching error: the code then chunked-scans `CopyPurchased`
// (mock `getLogs` + `getBlockNumber`). A transient (non-missing) getter error
// must rethrow, NOT silently scan into an empty result.

import { describe, expect, it, vi } from "vitest";
import type { PublicClient } from "viem";

import { COPY_PURCHASED_FROM_BLOCK, ESCROW_STATUS } from "./escrow";
import { findListingEscrows } from "./listing-escrows";

const LISTING = 5n;
const SEPOLIA = 11155111;
// The live per-chain floor, imported so the mocked heads track a redeploy's
// bump instead of stranding under it (head < floor ⇒ empty scan, M28).
const SEPOLIA_FLOOR = COPY_PURCHASED_FROM_BLOCK[SEPOLIA];

interface CopyLog {
  args: { listingIdx: bigint; escrowId: bigint };
  blockNumber: bigint;
}
function copyLog(escrowId: bigint, blockNumber: bigint): CopyLog {
  return { args: { listingIdx: LISTING, escrowId }, blockNumber };
}

interface ClientOpts {
  /** Getter path: the listing's escrowIds in the getter's append/ascending order. */
  escrowIds?: bigint[];
  /** Force the index getter to throw — "missing" ⇒ isMissingGetter → fallback;
   *  "transient" ⇒ a non-missing fault that must rethrow. */
  indexError?: "missing" | "transient";
  /** Fallback path: canned CopyPurchased logs + chain head. */
  logs?: CopyLog[];
  head?: bigint;
  /** Per-escrowId status override (default 0 AwaitingBuyerDecision). */
  statuses?: Record<string, number>;
  /** Per-escrowId `wasFallback` answers (default false when read). */
  wasFallback?: Record<string, boolean>;
}

function makeClient(opts: ClientOpts): PublicClient {
  const escrowIds = opts.escrowIds ?? [];
  return {
    getBlockNumber: vi.fn(async () => opts.head ?? SEPOLIA_FLOOR),
    getLogs: vi.fn(async () => opts.logs ?? []),
    readContract: vi.fn(async (params: { functionName: string; args: readonly unknown[] }) => {
      const { functionName, args } = params;
      if (functionName === "getListingEscrowCount") {
        if (opts.indexError === "missing") {
          throw new Error('execution reverted: getListingEscrowCount returned no data ("0x")');
        }
        if (opts.indexError === "transient") {
          throw new Error("HTTP request failed: 429 Too Many Requests");
        }
        return BigInt(escrowIds.length);
      }
      if (functionName === "getListingEscrows") {
        const start = Number(args[1] as bigint);
        const count = Number(args[2] as bigint);
        return escrowIds.slice(start, start + count);
      }
      if (functionName === "getEscrow") {
        // Minimal escrow — findListingEscrows only forwards it opaquely.
        const status = opts.statuses?.[String(args[0])] ?? 0;
        return { status, itemIdx: LISTING, escrowId: args[0] as bigint };
      }
      if (functionName === "wasFallback") {
        return opts.wasFallback?.[String(args[0])] ?? false;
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

describe("findListingEscrows — getter path (per-listing escrow index)", () => {
  it("reads getListingEscrowCount + paged getListingEscrows, sorts escrowId desc, never scans", async () => {
    // Getter returns append/ascending order; the output must be escrowId-desc.
    const client = makeClient({ escrowIds: [100n, 101n, 200n] });
    const rows = await findListingEscrows(LISTING, { publicClient: client, chainId: SEPOLIA });

    expect(rows.map((r) => r.escrowId)).toEqual([200n, 101n, 100n]);
    expect(rows[0].escrow).toBeDefined();
    const calls = readCalls(client);
    expect(calls.some((c) => c.functionName === "getListingEscrowCount")).toBe(true);
    expect(calls.some((c) => c.functionName === "getListingEscrows")).toBe(true);
    // The happy path is fully event-independent — no getLogs.
    expect(client.getLogs).not.toHaveBeenCalled();
    expect(client.getBlockNumber).not.toHaveBeenCalled();
  });

  it("pages getListingEscrows under the contract's 100-cap", async () => {
    const escrowIds = Array.from({ length: 150 }, (_, i) => BigInt(i));
    const client = makeClient({ escrowIds });
    const rows = await findListingEscrows(LISTING, { publicClient: client, chainId: SEPOLIA });

    expect(rows).toHaveLength(150);
    expect(rows[0].escrowId).toBe(149n); // sorted desc
    const pages = readCalls(client).filter((c) => c.functionName === "getListingEscrows");
    expect(pages).toHaveLength(2);
    expect(pages[0].args).toEqual([LISTING, 0n, 100n]);
    expect(pages[1].args).toEqual([LISTING, 100n, 50n]);
  });

  it("returns [] when the listing has no escrows (count 0) without paging or scanning", async () => {
    const client = makeClient({ escrowIds: [] });
    const rows = await findListingEscrows(LISTING, { publicClient: client, chainId: SEPOLIA });
    expect(rows).toEqual([]);
    expect(readCalls(client).some((c) => c.functionName === "getListingEscrows")).toBe(false);
    expect(client.getLogs).not.toHaveBeenCalled();
  });

  it("rethrows a transient index-read error instead of falling back to a scan", async () => {
    const client = makeClient({ indexError: "transient" });
    await expect(
      findListingEscrows(LISTING, { publicClient: client, chainId: SEPOLIA }),
    ).rejects.toThrow(/HTTP request failed/);
    expect(client.getLogs).not.toHaveBeenCalled();
  });
});

describe("findListingEscrows — chunked CopyPurchased fallback (getter absent)", () => {
  it("scans on a missing getter and sorts the escrowIds escrowId desc", async () => {
    const client = makeClient({
      indexError: "missing",
      logs: [copyLog(100n, 10n), copyLog(101n, 20n), copyLog(200n, 25n)],
    });
    const rows = await findListingEscrows(LISTING, { publicClient: client, chainId: SEPOLIA });

    expect(client.getLogs).toHaveBeenCalled();
    expect(rows.map((r) => r.escrowId)).toEqual([200n, 101n, 100n]);
  });

  it("getter and scan paths return the SAME escrows (same ids, same desc order)", async () => {
    const ids = [100n, 101n, 200n];
    const viaGetter = await findListingEscrows(LISTING, {
      publicClient: makeClient({ escrowIds: ids }),
      chainId: SEPOLIA,
    });
    const viaScan = await findListingEscrows(LISTING, {
      publicClient: makeClient({
        indexError: "missing",
        logs: ids.map((id, i) => copyLog(id, BigInt(10 + i))),
      }),
      chainId: SEPOLIA,
    });
    expect(viaScan.map((r) => r.escrowId)).toEqual(viaGetter.map((r) => r.escrowId));
  });

  it("filters the fallback getLogs by the listingIdx topic and the per-chain floor", async () => {
    const client = makeClient({ indexError: "missing", logs: [] });
    await findListingEscrows(LISTING, { publicClient: client, chainId: SEPOLIA });
    const call = vi.mocked(client.getLogs).mock.calls[0][0] as { args: unknown; fromBlock: bigint };
    expect(call.args).toEqual({ listingIdx: LISTING });
    expect(call.fromBlock).toBe(SEPOLIA_FLOOR);
  });

  it("uses fromBlock 0n in the fallback on chains without a configured floor", async () => {
    // head 0n → a single [0n, 0n] window (asserting the first window's fromBlock).
    const client = makeClient({ indexError: "missing", logs: [], head: 0n });
    await findListingEscrows(LISTING, { publicClient: client, chainId: 1 });
    const call = vi.mocked(client.getLogs).mock.calls[0][0] as { fromBlock: bigint };
    expect(call.fromBlock).toBe(0n);
  });
});

describe("findListingEscrows — terminal-row wasFallback (50/50 discriminator)", () => {
  it("reads wasFallback ONLY for terminal-dispute escrows, mirroring findMyPurchases", async () => {
    const client = makeClient({
      escrowIds: [100n, 200n, 300n],
      statuses: {
        "100": ESCROW_STATUS.DisputeEndedPublisherWon,
        "300": ESCROW_STATUS.DisputeEndedBuyerWon,
        // 200 stays 0 (AwaitingBuyerDecision) → never read.
      },
      wasFallback: { "100": true },
    });
    const rows = await findListingEscrows(LISTING, { publicClient: client, chainId: SEPOLIA });

    const byId = new Map(rows.map((r) => [r.escrowId, r]));
    expect(byId.get(100n)?.wasFallback).toBe(true); // genuine 50/50
    expect(byId.get(300n)?.wasFallback).toBe(false); // buyer-won: read, false
    expect(byId.get(200n)?.wasFallback).toBeUndefined(); // non-terminal: never read
    const fallbackReads = vi
      .mocked(client.readContract)
      .mock.calls.map((c) => c[0] as { functionName: string; args: readonly unknown[] })
      .filter((p) => p.functionName === "wasFallback");
    expect(fallbackReads).toHaveLength(2);
    expect(fallbackReads.map((p) => p.args)).toEqual(expect.arrayContaining([[100n], [300n]]));
  });
});
