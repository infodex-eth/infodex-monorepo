// Bounded `getLogs` scanning (M21.0).
//
// Public Sepolia RPCs cap `eth_getLogs` look-back: thirdweb (viem's default
// Sepolia endpoint) rejects anything wider than a 10,000-block range. Every
// core buyer/court read used to scan `[deployBlock, "latest"]` in a single
// call, so as the chain grew past the cap the read threw ("eth_getLogs is
// limited to a 10,000 range") and the Purchased tab / dispute UI broke. This
// module windows the scan under the cap.
//
// `getLogsChunked` is a drop-in for `client.getLogs` for the
// `fromBlock`/`toBlock` (range) form: same filter args, but the requested span
// is split into inclusive ≤`maxRange`-block windows fetched through a bounded
// worker pool and concatenated in ascending block order. M21.2 reuses it as the
// fallback branch behind the on-chain getters (gated by `isMissingGetter`), so
// nothing here is throwaway.
//
// Client is typed `Pick<PublicClient, "getLogs" | "getBlockNumber">` so it is
// unit-testable with a plain mock (matching `purchases.test.ts`). The cached-SDK
// proxy passes a bare `.getLogs` / `.getBlockNumber` call straight through
// uncached (no `.withCache(...)` — see `sdk-cacher.ts`), so windowing sees live
// data.

import type { AbiEvent, GetLogsParameters, GetLogsReturnType, PublicClient } from "viem";

/** Headroom under the public-RPC 10,000-block `eth_getLogs` cap. */
export const DEFAULT_MAX_RANGE = 9_000n;
/** Bounded concurrency for the window worker pool. The public RPCs rate-limit
 *  (429) under burst load — three in flight is a safe default (see the
 *  `VITE_SEPOLIA_RPC_URL` note in `chain-config.ts`). */
export const DEFAULT_CONCURRENCY = 3;
/** Total attempts per window, including the first (M24.5 S2b). A FINITE cap, so
 *  a genuinely-failing window still rejects the whole scan rather than collapsing
 *  into a silent empty result — mirrors `isMissingGetter`'s "transient faults
 *  must surface" contract. A single transient 429/timeout retries that one window
 *  instead of rejecting the whole emit-only scan (e.g. ERC-1497 evidence, which
 *  has no getter, so retry is the only lever). */
export const DEFAULT_MAX_ATTEMPTS = 3;
/** Base backoff (ms) between per-window retries; doubles each retry (250, 500). */
export const DEFAULT_BACKOFF_MS = 250;

/** The range-form `getLogs` parameters, plus the windowing controls. `fromBlock`
 *  is required (a bounded scan has no genesis-to-head default); `toBlock`
 *  defaults to the current head, resolved via `getBlockNumber()`. */
type GetLogsChunkedArgs<
  abiEvent extends AbiEvent | undefined,
  abiEvents extends readonly AbiEvent[] | readonly unknown[] | undefined,
  strict extends boolean | undefined,
> = GetLogsParameters<abiEvent, abiEvents, strict, bigint, bigint> & {
  fromBlock: bigint;
  toBlock?: bigint;
  /** Inclusive max blocks per window. Default `DEFAULT_MAX_RANGE` (9_000n). */
  maxRange?: bigint;
  /** Max windows fetched concurrently. Default `DEFAULT_CONCURRENCY` (3). */
  concurrency?: number;
  /** Total attempts per window (incl. the first). Default `DEFAULT_MAX_ATTEMPTS`
   *  (3). Finite — a window that fails past it rejects the whole scan. */
  maxAttempts?: number;
  /** Base backoff (ms) between per-window retries; doubles each retry. Default
   *  `DEFAULT_BACKOFF_MS` (250). */
  backoffMs?: number;
};

type GetLogsClient = Pick<PublicClient, "getLogs" | "getBlockNumber">;

interface BlockWindow {
  readonly from: bigint;
  readonly to: bigint;
}

/** Split `[fromBlock, head]` into inclusive windows of at most `maxRange` blocks
 *  (`to = from + maxRange - 1`, last window clamped to `head`). */
function splitWindows(fromBlock: bigint, head: bigint, maxRange: bigint): BlockWindow[] {
  const windows: BlockWindow[] = [];
  for (let from = fromBlock; from <= head; from += maxRange) {
    const to = from + maxRange - 1n;
    windows.push({ from, to: to < head ? to : head });
  }
  return windows;
}

/** Run `task` over `items` with at most `concurrency` in flight, preserving
 *  input order in the result (results[i] ← task(items[i])). */
async function mapPooled<T, R>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await task(items[i]);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

/** Resolve after `ms` (microtask when `ms <= 0`, so test backoff can be 0). */
async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Run `task`, retrying on rejection up to `attempts` total tries with
 *  exponential backoff (`backoffMs * 2^n`). Re-throws the LAST error once the
 *  budget is exhausted — a genuinely-failing window must surface, never be
 *  swallowed into an empty scan (M24.5 S2b). */
async function withRetry<R>(
  task: () => Promise<R>,
  attempts: number,
  backoffMs: number
): Promise<R> {
  const total = Math.max(1, attempts);
  let lastErr: unknown;
  for (let i = 0; i < total; i++) {
    try {
      return await task();
    } catch (err) {
      lastErr = err;
      if (i < total - 1) await sleep(backoffMs * 2 ** i);
    }
  }
  throw lastErr;
}

/** `client.getLogs` for a `[fromBlock, toBlock]` range, windowed under the
 *  public-RPC look-back cap. Resolves the head via `getBlockNumber()` when
 *  `toBlock` is omitted, fetches inclusive ≤`maxRange`-block windows through a
 *  bounded worker pool, and concatenates the logs in ascending block order.
 *  Returns `[]` (no RPC call beyond the head resolve) when `fromBlock > head`. */
export async function getLogsChunked<
  const abiEvent extends AbiEvent | undefined = undefined,
  const abiEvents extends
    | readonly AbiEvent[]
    | readonly unknown[]
    | undefined = abiEvent extends AbiEvent ? [abiEvent] : undefined,
  strict extends boolean | undefined = undefined,
>(
  client: GetLogsClient,
  args: GetLogsChunkedArgs<abiEvent, abiEvents, strict>
): Promise<GetLogsReturnType<abiEvent, abiEvents, strict, bigint, bigint>> {
  const {
    fromBlock,
    toBlock,
    maxRange = DEFAULT_MAX_RANGE,
    concurrency = DEFAULT_CONCURRENCY,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    backoffMs = DEFAULT_BACKOFF_MS,
    ...filter
  } = args;

  const head = toBlock ?? (await client.getBlockNumber());
  type Result = GetLogsReturnType<abiEvent, abiEvents, strict, bigint, bigint>;
  if (fromBlock > head) return [] as unknown as Result;

  const windows = splitWindows(fromBlock, head, maxRange);
  // Each window retries independently (bounded) so one transient 429/timeout
  // doesn't reject the whole scan; the pool + ascending concatenation are
  // unchanged. A window that fails past `maxAttempts` still rejects.
  const perWindow = await mapPooled(windows, concurrency, (w) =>
    withRetry(
      () =>
        client.getLogs({
          ...filter,
          fromBlock: w.from,
          toBlock: w.to,
        } as GetLogsParameters<abiEvent, abiEvents, strict, bigint, bigint>),
      maxAttempts,
      backoffMs
    )
  );

  // Windows are ascending and each window's logs are ascending, so the flat
  // concatenation is globally ascending by block.
  return perWindow.flat() as unknown as Result;
}

/** True when a `readContract` failed because the function is absent from the
 *  deployed contract — an old deploy or the wrong chain — rather than a
 *  transient RPC fault. Exported for M21.2's getter→scan fallback gate: a
 *  missing getter falls back to `getLogsChunked`, but a transient error must
 *  surface (NOT be silently swallowed into an empty scan).
 *
 *  Matches viem's shapes for "this getter isn't here":
 *   - `AbiFunctionNotFoundError` — the fn isn't in the local ABI;
 *   - `ContractFunctionZeroDataError` / "returned no data" — the call hit a
 *     contract/chain where the selector returns nothing (`0x`);
 *   - an empty revert (raw `data` exactly `"0x"`, no decoded reason).
 *  Transient faults (timeouts, 429, network, reasoned reverts) → false. */
export function isMissingGetter(err: unknown): boolean {
  const names = new Set<string>();
  const parts: string[] = [];

  // Walk the viem cause chain (viem nests the root cause under `.cause`).
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const o = cur as {
      name?: string;
      message?: string;
      shortMessage?: string;
      data?: unknown;
      cause?: unknown;
    };
    if (o.name) names.add(o.name);
    if (o.message) parts.push(o.message);
    if (o.shortMessage) parts.push(o.shortMessage);
    if (typeof o.data === "string") parts.push(`data=${o.data}`);
    cur = o.cause;
  }

  if (names.has("AbiFunctionNotFoundError") || names.has("ContractFunctionZeroDataError")) {
    return true;
  }

  const blob = parts.join(" || ");
  return (
    /returned no data \("?0x"?\)/i.test(blob) ||
    /not found on ABI/i.test(blob) ||
    // Empty revert: raw data is exactly "0x" (a reasoned revert has hex after 0x).
    /data=0x(?![0-9a-fA-F])/i.test(blob)
  );
}
