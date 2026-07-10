// Hook-level tests for the useListings error surface (RPC-resilience track).
//
// The pure page walk is covered in use-listings.test.ts; THESE tests pin the
// stateful failure contract the pages rely on: a failed page read (1) rides
// through ONE automatic retry with `loading` still true (skeleton, not a
// flash of error), (2) surfaces `error` only after the retry also fails —
// never a silent fake-empty feed — and (3) `retry()` clears it and resumes
// from the un-advanced cursor. Rendered with preact's own test-utils `act`
// (no JSX — plain `h()` calls, so no test-only JSX pipeline is needed) and a
// vi.mock'd useViem.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";

const viemMock = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/components/providers/viem-provider", () => ({
  useViem: () => viemMock.client,
}));

import {
  AUTO_RETRY_DELAY_MS,
  useListings,
  type PaginatedListingsFeed,
} from "./use-listings";

let latest: PaginatedListingsFeed | null = null;
function Probe() {
  latest = useListings();
  return null;
}

/** Mock client: `getListings` behavior injected per test; `sentinelLength`
 *  answers 0 and the badge multicall answers empty — both irrelevant here. */
function makeClient(getListings: () => Promise<unknown>) {
  return {
    readContract: vi.fn(async (p: { functionName: string }) =>
      p.functionName === "sentinelLength" ? 0n : getListings()
    ),
    multicall: vi.fn(async () => []),
  };
}

describe("useListings — error surfacing + retry", () => {
  let container: HTMLElement;

  beforeEach(() => {
    vi.useFakeTimers();
    latest = null;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(async () => {
    await act(async () => render(null, container));
    container.remove();
    vi.useRealTimers();
  });

  it("keeps loading through the auto-retry window, then surfaces the error", async () => {
    let calls = 0;
    viemMock.client = makeClient(async () => {
      calls += 1;
      throw new Error(`rpc down ${calls}`);
    });
    await act(async () => {
      render(h(Probe, null), container);
    });
    // Attempt 0 failed; the auto-retry is scheduled — still loading, no error
    // yet (the page shows the skeleton, not a flash of error card).
    expect(calls).toBe(1);
    expect(latest!.loading).toBe(true);
    expect(latest!.error).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RETRY_DELAY_MS);
    });
    expect(calls).toBe(2);
    expect(latest!.error).toBeTruthy();
    expect(latest!.loading).toBe(false);
    // The cursor never advanced and the walk never proved an end sentinel.
    expect(latest!.hasMore).toBe(true);
    expect(latest!.listings[1]).toHaveLength(0);
  });

  it("recovers silently when the auto-retry succeeds (no error ever surfaces)", async () => {
    let calls = 0;
    viemMock.client = makeClient(async () => {
      calls += 1;
      if (calls === 1) throw new Error("transient blip");
      return [[{ listingIdx: 7n }], [7n]];
    });
    await act(async () => {
      render(h(Probe, null), container);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RETRY_DELAY_MS);
    });
    expect(latest!.error).toBeNull();
    expect(latest!.loading).toBe(false);
    expect(latest!.listings[1]).toEqual([7n]);
  });

  it("retry() clears the surfaced error and reloads from the un-advanced cursor", async () => {
    let fail = true;
    viemMock.client = makeClient(async () => {
      if (fail) throw new Error("rpc down");
      return [[{ listingIdx: 3n }], [3n]];
    });
    await act(async () => {
      render(h(Probe, null), container);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RETRY_DELAY_MS);
    });
    expect(latest!.error).toBeTruthy();

    fail = false;
    await act(async () => {
      latest!.retry();
      // retry() kicks a floating async load — drain its microtask chain so the
      // resulting state lands before act's final flush.
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(latest!.error).toBeNull();
    expect(latest!.listings[1]).toEqual([3n]);
    expect(latest!.hasMore).toBe(false); // short page → walk complete
  });
});
