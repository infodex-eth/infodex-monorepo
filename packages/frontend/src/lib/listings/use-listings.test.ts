// Tests for the M24.5 cursor-walk page helper (`fetchListingsPage`).
//
// `fetchListingsPage` is the pure page-fetch-and-advance seam the `useListings`
// hook composes. The client is mocked to `Pick<PublicClient, "readContract">`
// (mirrors `log-scan.ts`'s seam + `purchases.test.ts`): each call answers
// `getListings(nodeIdxStart, cnt, true)` from a synthetic linked list, so the
// walk's accumulate + short-page-stop + resume-cursor logic is unit-testable
// with no chain. Driving the helper in a loop reproduces the hook's `loadMore`.

import { describe, expect, it, vi } from "vitest";
import type { PublicClient } from "viem";

import {
  LISTING_NODE_OFFSET,
  PAGE_SIZE,
  fetchListingsPage,
  fetchSentinelLength,
  type GetListingsReturn,
  type ListingsPageResult,
} from "./use-listings";

/** A minimal Listing struct — the helper only inspects `idxs` for the cursor;
 *  `objs` are passed through opaquely. Tag with the idx so accumulation order is
 *  checkable. */
function makeListing(idx: bigint): GetListingsReturn[0][number] {
  return { listingIdx: idx } as unknown as GetListingsReturn[0][number];
}

/** Mock `getListings(nodeIdxStart, cnt, true)` over `orderedIdxs` (the linked
 *  list in traversal order — the backward `prev` walk is NEWEST-FIRST, so
 *  descending listing idxs). A sentinel head (`start < 4`) walks from the first
 *  listing; a listing node (`li + 4`) resumes EXCLUSIVE of `li` (the on-chain
 *  getter reads `node.prev` first). Records each call's `(start, cnt)`. */
function makeClient(orderedIdxs: bigint[]) {
  const calls: Array<{ start: bigint; cnt: number }> = [];
  const client = {
    readContract: vi.fn(async (params: { functionName: string; args: readonly unknown[] }) => {
      expect(params.functionName).toBe("getListings");
      const start = params.args[0] as bigint;
      const cnt = Number(params.args[1]);
      expect(params.args[2]).toBe(true); // newest-first walk
      calls.push({ start, cnt });

      let startPos: number;
      if (start < LISTING_NODE_OFFSET) {
        startPos = 0; // sentinel head → from the first listing
      } else {
        const at = orderedIdxs.findIndex((i) => i === start - LISTING_NODE_OFFSET);
        startPos = at + 1; // EXCLUSIVE of the start node
      }
      const pageIdxs = orderedIdxs.slice(startPos, startPos + cnt);
      return [pageIdxs.map(makeListing), pageIdxs] as GetListingsReturn;
    }),
  } as unknown as Pick<PublicClient, "readContract">;
  return { client, calls };
}

/** Drive `fetchListingsPage` exactly as the hook's `loadMore` loop does. */
async function walk(
  client: Pick<PublicClient, "readContract">,
  sentinel: bigint,
  pageSize = 20
) {
  const acc: bigint[] = [];
  const pages: ListingsPageResult[] = [];
  let cursor: bigint | null = sentinel;
  while (cursor !== null) {
    const page: ListingsPageResult = await fetchListingsPage(client, cursor, pageSize);
    acc.push(...page.idxs);
    pages.push(page);
    cursor = page.nextCursor;
  }
  return { acc, pages };
}

describe("fetchListingsPage — cursor walk", () => {
  it("walks a full page then a short page, accumulating ALL idxs and stopping", async () => {
    // 25 listings, page size 20 → page 1 full (20), page 2 short (5) → stop.
    // Traversal order is newest-first: idxs 24 → 0.
    const all = Array.from({ length: 25 }, (_, i) => BigInt(24 - i));
    const { client, calls } = makeClient(all);

    const { acc, pages } = await walk(client, 0n, 20);

    // Every idx is reachable — the old cap-of-10 is gone.
    expect(acc).toEqual(all);
    expect(pages).toHaveLength(2);
    expect(pages[0].idxs).toHaveLength(20);
    expect(pages[1].idxs).toHaveLength(5);
    // Page 1 was full → resume cursor is its last listingIdx (5) + 4.
    expect(pages[0].nextCursor).toBe(5n + LISTING_NODE_OFFSET);
    // Page 2 was short → walk reached the sentinel, no further pages.
    expect(pages[1].nextCursor).toBeNull();
    // Page 2 resumed from page 1's tail cursor (exclusive) — no duplication.
    expect(calls).toEqual([
      { start: 0n, cnt: 20 },
      { start: 9n, cnt: 20 },
    ]);
  });

  it("resumes at lastIdx + 4 for a single full page", async () => {
    const all = Array.from({ length: 20 }, (_, i) => BigInt(119 - i));
    const { client } = makeClient(all);
    const page = await fetchListingsPage(client, 0n, 20);
    expect(page.idxs).toHaveLength(20);
    expect(page.nextCursor).toBe(100n + LISTING_NODE_OFFSET); // last (100) + 4
  });

  it("stops immediately when the first page is short", async () => {
    const all = [2n, 1n, 0n];
    const { client, calls } = makeClient(all);
    const page = await fetchListingsPage(client, 0n, 20);
    expect(page.idxs).toEqual([2n, 1n, 0n]);
    expect(page.nextCursor).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("threads the starting sentinel node through to the first getListings call", async () => {
    const all = Array.from({ length: 3 }, (_, i) => BigInt(2 - i));
    // Under-staked sentinel (node 3) — same walk, different head.
    const { client, calls } = makeClient(all);
    await fetchListingsPage(client, 3n, 20);
    expect(calls[0].start).toBe(3n);
  });

  it("terminates with one trailing empty page when the total is an exact multiple", async () => {
    // 20 listings, page size 20 → page 1 full (20), page 2 empty (0 < 20) → stop.
    const all = Array.from({ length: 20 }, (_, i) => BigInt(19 - i));
    const { client, calls } = makeClient(all);
    const { acc, pages } = await walk(client, 0n, 20);
    expect(acc).toEqual(all);
    expect(pages).toHaveLength(2);
    expect(pages[1].idxs).toHaveLength(0);
    expect(pages[1].nextCursor).toBeNull();
    expect(calls[1].start).toBe(0n + LISTING_NODE_OFFSET);
  });
});

describe("fetchListingsPage — error propagation (RPC resilience)", () => {
  it("propagates read failures to the caller — never a fake-empty page", async () => {
    // The 2026-07-08 incident: an RPC failure swallowed into an empty result
    // renders as "No listings yet". The page helper must THROW so the hook's
    // retry/error surface (use-listings.hook.test.ts) can do its job.
    const readContract = vi.fn(async () => {
      throw new Error('The contract function "getListings" returned no data ("0x")');
    });
    const client = { readContract } as unknown as Pick<PublicClient, "readContract">;
    await expect(fetchListingsPage(client, 0n, 20)).rejects.toThrow(/returned no data/);
  });
});

describe("PAGE_SIZE", () => {
  it("stays within the contract MAX_LISTINGS_IN_FETCH cap (20)", () => {
    expect(PAGE_SIZE).toBeGreaterThan(0);
    expect(PAGE_SIZE).toBeLessThanOrEqual(20);
  });
});

describe("fetchSentinelLength — the showing-X-of-Y total (M24.7)", () => {
  it("reads sentinelLength(listId) and returns it as a number", async () => {
    const readContract = vi.fn(async (params: { functionName: string; args: readonly unknown[] }) => {
      expect(params.functionName).toBe("sentinelLength");
      expect(params.args).toEqual([0]); // listId 0 = unsold (passed as uint8 number)
      return 42n;
    });
    const client = { readContract } as unknown as Pick<PublicClient, "readContract">;
    expect(await fetchSentinelLength(client, 0n)).toBe(42);
  });

  it("degrades to null when the getter is absent / the read fails", async () => {
    const readContract = vi.fn(async () => {
      throw new Error('execution reverted: sentinelLength returned no data ("0x")');
    });
    const client = { readContract } as unknown as Pick<PublicClient, "readContract">;
    expect(await fetchSentinelLength(client, 0n)).toBeNull();
  });

  it("threads the sentinel listId through (e.g. 3 = under-staked)", async () => {
    const readContract = vi.fn(async (params: { args: readonly unknown[] }) => {
      expect(params.args).toEqual([3]);
      return 7n;
    });
    const client = { readContract } as unknown as Pick<PublicClient, "readContract">;
    expect(await fetchSentinelLength(client, 3n)).toBe(7);
  });
});
