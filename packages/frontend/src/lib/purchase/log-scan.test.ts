// Tests for the M21.0 chunked log-scan helper.
//
// The client is mocked to `Pick<PublicClient, "getLogs" | "getBlockNumber">`:
// `getBlockNumber` resolves the head, `getLogs` records each window's bounds
// (and optionally returns one canned log per window). No chain needed.

import { describe, expect, it, vi } from "vitest";
import type { PublicClient } from "viem";

import {
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_ATTEMPTS,
  getLogsChunked,
  isMissingGetter,
} from "./log-scan";

type WindowArg = { fromBlock: bigint; toBlock: bigint };

/** A mock client recording every getLogs window and the peak concurrency. */
function makeClient(opts: {
  head?: bigint;
  /** One canned log per window (e.g. tag it with its fromBlock). */
  logFor?: (w: WindowArg) => unknown;
  /** Per-window async delay (ms) to force out-of-order completion. */
  delayFor?: (w: WindowArg) => number;
}) {
  const windows: WindowArg[] = [];
  let inFlight = 0;
  let peak = 0;
  const client = {
    getBlockNumber: vi.fn(async () => opts.head ?? 0n),
    getLogs: vi.fn(async (p: WindowArg) => {
      windows.push({ fromBlock: p.fromBlock, toBlock: p.toBlock });
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const ms = opts.delayFor?.(p) ?? 0;
      if (ms > 0) await new Promise((r) => setTimeout(r, ms));
      else await Promise.resolve();
      inFlight -= 1;
      return opts.logFor ? [opts.logFor(p)] : [];
    }),
  } as unknown as Pick<PublicClient, "getLogs" | "getBlockNumber">;
  return { client, windows, peak: () => peak };
}

describe("getLogsChunked — window math", () => {
  it("splits [fromBlock, head] into inclusive ≤maxRange windows, last clamped", async () => {
    const { client, windows } = makeClient({ head: 20_000n });
    await getLogsChunked(client, { address: "0xabc", fromBlock: 0n, maxRange: 9_000n });
    expect(windows).toEqual([
      { fromBlock: 0n, toBlock: 8_999n },
      { fromBlock: 9_000n, toBlock: 17_999n },
      { fromBlock: 18_000n, toBlock: 20_000n }, // clamped to head
    ]);
    // Every window spans at most maxRange blocks (inclusive).
    for (const w of windows) expect(w.toBlock - w.fromBlock + 1n).toBeLessThanOrEqual(9_000n);
  });

  it("emits a single [from, head] window when the span fits in maxRange", async () => {
    const { client, windows } = makeClient({ head: 100n });
    await getLogsChunked(client, { address: "0xabc", fromBlock: 50n, maxRange: 9_000n });
    expect(windows).toEqual([{ fromBlock: 50n, toBlock: 100n }]);
  });

  it("handles an exact multiple of maxRange without a trailing empty window", async () => {
    const { client, windows } = makeClient({ head: 17_999n });
    await getLogsChunked(client, { address: "0xabc", fromBlock: 0n, maxRange: 9_000n });
    expect(windows).toEqual([
      { fromBlock: 0n, toBlock: 8_999n },
      { fromBlock: 9_000n, toBlock: 17_999n },
    ]);
  });

  it("resolves the head via getBlockNumber when toBlock is omitted", async () => {
    const { client } = makeClient({ head: 9_999n });
    await getLogsChunked(client, { address: "0xabc", fromBlock: 0n });
    expect(client.getBlockNumber).toHaveBeenCalledTimes(1);
  });

  it("uses an explicit toBlock without calling getBlockNumber", async () => {
    const { client, windows } = makeClient({ head: 999_999n });
    await getLogsChunked(client, { address: "0xabc", fromBlock: 0n, toBlock: 5_000n, maxRange: 9_000n });
    expect(client.getBlockNumber).not.toHaveBeenCalled();
    expect(windows).toEqual([{ fromBlock: 0n, toBlock: 5_000n }]);
  });
});

describe("getLogsChunked — fromBlock > head", () => {
  it("returns [] and issues no getLogs call", async () => {
    const { client, windows } = makeClient({ head: 5n });
    const out = await getLogsChunked(client, { address: "0xabc", fromBlock: 100n });
    expect(out).toEqual([]);
    expect(windows).toHaveLength(0);
    expect(client.getLogs).not.toHaveBeenCalled();
  });
});

describe("getLogsChunked — concurrency + ordering", () => {
  it("caps in-flight windows at `concurrency`", async () => {
    // 5 windows, cap 2 → peak in-flight must be exactly 2.
    const { client, peak } = makeClient({ head: 44_999n, delayFor: () => 5 });
    await getLogsChunked(client, { address: "0xabc", fromBlock: 0n, maxRange: 9_000n, concurrency: 2 });
    expect(peak()).toBe(2);
  });

  it("never exceeds the window count when concurrency is larger", async () => {
    const { client, peak } = makeClient({ head: 17_999n, delayFor: () => 5 });
    await getLogsChunked(client, { address: "0xabc", fromBlock: 0n, maxRange: 9_000n, concurrency: 10 });
    expect(peak()).toBe(2); // only 2 windows exist
  });

  it("concatenates in ascending block order despite out-of-order completion", async () => {
    // Reverse the completion order (earliest window resolves last), then assert
    // the result is still ascending by the per-window tag.
    const { client } = makeClient({
      head: 20_000n,
      logFor: (w) => ({ blockNumber: w.fromBlock }),
      delayFor: (w) => Number(20_000n - w.fromBlock) / 1_000, // 20ms, 11ms, 2ms
    });
    const logs = (await getLogsChunked(client, {
      address: "0xabc",
      fromBlock: 0n,
      maxRange: 9_000n,
      concurrency: 5,
    })) as unknown as Array<{ blockNumber: bigint }>;
    expect(logs.map((l) => l.blockNumber)).toEqual([0n, 9_000n, 18_000n]);
  });

  it("defaults concurrency to DEFAULT_CONCURRENCY (3)", async () => {
    const { client, peak } = makeClient({ head: 89_999n, delayFor: () => 5 });
    await getLogsChunked(client, { address: "0xabc", fromBlock: 0n, maxRange: 9_000n });
    expect(peak()).toBe(DEFAULT_CONCURRENCY);
  });
});

describe("getLogsChunked — per-window retry (M24.5 S2b)", () => {
  /** Mock whose getLogs fails the first `failWindows.get(fromBlock)` attempts of
   *  each window, then succeeds with one canned log tagged by `fromBlock`.
   *  Records the attempt count per window. */
  function makeRetryClient(opts: { head: bigint; failWindows: Map<bigint, number> }) {
    const attemptsByWindow = new Map<bigint, number>();
    const client = {
      getBlockNumber: vi.fn(async () => opts.head),
      getLogs: vi.fn(async (p: WindowArg) => {
        const n = (attemptsByWindow.get(p.fromBlock) ?? 0) + 1;
        attemptsByWindow.set(p.fromBlock, n);
        if (n <= (opts.failWindows.get(p.fromBlock) ?? 0)) {
          throw new Error("HTTP request failed: 429 Too Many Requests");
        }
        return [{ blockNumber: p.fromBlock }];
      }),
    } as unknown as Pick<PublicClient, "getLogs" | "getBlockNumber">;
    return { client, attemptsByWindow };
  }

  it("retries a window that fails once, then resolves the whole scan ascending", async () => {
    // 3 windows (0, 9000, 18000); the middle one fails its first attempt.
    const { client, attemptsByWindow } = makeRetryClient({
      head: 20_000n,
      failWindows: new Map([[9_000n, 1]]),
    });
    const logs = (await getLogsChunked(client, {
      address: "0xabc",
      fromBlock: 0n,
      maxRange: 9_000n,
      backoffMs: 0, // no real delay in tests
    })) as unknown as Array<{ blockNumber: bigint }>;
    // The whole scan still resolves, one log per window, ascending by block.
    expect(logs.map((l) => l.blockNumber)).toEqual([0n, 9_000n, 18_000n]);
    // The failing window was attempted twice (1 fail + 1 success); others once.
    expect(attemptsByWindow.get(9_000n)).toBe(2);
    expect(attemptsByWindow.get(0n)).toBe(1);
    expect(attemptsByWindow.get(18_000n)).toBe(1);
  });

  it("rejects (does NOT silently empty) when a window fails past the retry cap", async () => {
    const { client, attemptsByWindow } = makeRetryClient({
      head: 8_999n,
      failWindows: new Map([[0n, 99]]), // always fails
    });
    await expect(
      getLogsChunked(client, {
        address: "0xabc",
        fromBlock: 0n,
        maxRange: 9_000n,
        maxAttempts: 3,
        backoffMs: 0,
      })
    ).rejects.toThrow(/429/);
    // Exhausted exactly the finite budget — not an unbounded retry loop.
    expect(attemptsByWindow.get(0n)).toBe(3);
  });

  it("defaults to DEFAULT_MAX_ATTEMPTS finite tries", async () => {
    const { client, attemptsByWindow } = makeRetryClient({
      head: 8_999n,
      failWindows: new Map([[0n, 99]]),
    });
    await expect(
      getLogsChunked(client, { address: "0xabc", fromBlock: 0n, maxRange: 9_000n, backoffMs: 0 })
    ).rejects.toThrow(/429/);
    expect(attemptsByWindow.get(0n)).toBe(DEFAULT_MAX_ATTEMPTS);
  });

  it("succeeds on the last allowed attempt under a custom maxAttempts", async () => {
    const { client, attemptsByWindow } = makeRetryClient({
      head: 8_999n,
      failWindows: new Map([[0n, 2]]), // fail twice, succeed on the 3rd
    });
    const logs = (await getLogsChunked(client, {
      address: "0xabc",
      fromBlock: 0n,
      maxRange: 9_000n,
      maxAttempts: 3,
      backoffMs: 0,
    })) as unknown as Array<{ blockNumber: bigint }>;
    expect(logs.map((l) => l.blockNumber)).toEqual([0n]);
    expect(attemptsByWindow.get(0n)).toBe(3);
  });
});

describe("isMissingGetter", () => {
  it("is true for AbiFunctionNotFoundError", () => {
    expect(isMissingGetter({ name: "AbiFunctionNotFoundError", message: "fn not found" })).toBe(true);
  });

  it("is true for ContractFunctionZeroDataError (even when wrapped in a cause chain)", () => {
    const err = {
      name: "ContractFunctionExecutionError",
      message: "wrapper",
      cause: { name: "ContractFunctionZeroDataError", message: 'returned no data ("0x")' },
    };
    expect(isMissingGetter(err)).toBe(true);
  });

  it('is true for a "returned no data" message', () => {
    expect(isMissingGetter(new Error('The contract function "x" returned no data ("0x").'))).toBe(true);
  });

  it("is true for an empty revert (raw data exactly 0x)", () => {
    expect(isMissingGetter({ name: "ContractFunctionRevertedError", data: "0x" })).toBe(true);
  });

  it("is false for a reasoned revert (data carries a real reason)", () => {
    expect(
      isMissingGetter({
        name: "ContractFunctionRevertedError",
        data: "0x08c379a000000000000000000000000000000000000000000000000000000000",
        message: "reverted: Ownable: caller is not the owner",
      })
    ).toBe(false);
  });

  it("is false for transient RPC faults (must not be swallowed)", () => {
    expect(isMissingGetter({ name: "TimeoutError", message: "request timed out" })).toBe(false);
    expect(isMissingGetter(new Error("HTTP request failed: 429 Too Many Requests"))).toBe(false);
    expect(isMissingGetter(new Error("fetch failed"))).toBe(false);
  });

  it("is false for non-error inputs", () => {
    expect(isMissingGetter(null)).toBe(false);
    expect(isMissingGetter(undefined)).toBe(false);
    expect(isMissingGetter("0x")).toBe(false);
  });
});
