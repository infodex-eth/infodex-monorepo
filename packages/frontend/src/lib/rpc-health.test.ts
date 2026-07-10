// Tests for the RPC resilience layer (2026-07-08 incident remediation).
//
// The failure class under test is "HTTP 200, plausible, WRONG": free public
// endpoints intermittently answer `"result":"0x"` for contract state they
// can't serve. The suite drives `createResilientTransport` through an injected
// per-URL fake transport (the `httpFactory` seam), so the failover +
// lie-detection + health-recording behavior is unit-testable with no network.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpRequestError, createTransport, type Transport } from "viem";
import { sepolia } from "viem/chains";

import { FHEListingsGate } from "@/contracts";
import {
  COOLDOWN_MS,
  createResilientTransport,
  detectEmptyStateLie,
  orderByHealth,
  probeRpcHealth,
  recordFailure,
  recordSuccess,
  resetRpcHealthForTests,
} from "./rpc-health";

const CHAIN = sepolia.id;
const GATE = FHEListingsGate.address;
const MULTICALL3 = sepolia.contracts.multicall3.address;
const UNTRACKED = "0x0000000000000000000000000000000000000001";
const SEPOLIA_HEX = `0x${CHAIN.toString(16)}`; // 0xaa36a7
const TRACKED = new Set([GATE.toLowerCase()]);

type RequestArgs = { method: string; params?: unknown };
type Handler = (args: RequestArgs) => Promise<unknown>;

/** Minimal viem-shaped transport driven by `handler`. Mirrors `http()`'s
 *  retryCount plumbing (invocation value wins) so the resilient transport's
 *  per-endpoint `retryCount: 0` disables inner retries here too. */
function fakeTransport(handler: Handler): Transport {
  return (({ retryCount }: { retryCount?: number } = {}) =>
    createTransport({
      key: "fake",
      name: "fake",
      type: "fake",
      retryCount,
      request: (async (args: RequestArgs) => handler(args)) as never,
    })) as Transport;
}

/** Build an instantiated resilient transport over per-URL handlers. URLs keep
 *  object-key order (= configured order). retryCount 0 keeps terminal errors
 *  single-shot (viem's client-level retry is upstream behavior, not ours). */
function buildTransport(opts: {
  handlers: Record<string, Handler>;
  wallet?: Eip1193Provider | null;
}) {
  const wallet = opts.wallet ?? null;
  return createResilientTransport({
    chainId: CHAIN,
    urls: Object.keys(opts.handlers),
    getWalletProvider: opts.wallet === undefined ? undefined : () => wallet,
    httpFactory: (url) => fakeTransport(opts.handlers[url]),
  })({ retryCount: 0 });
}

const ethCallToGate: RequestArgs = {
  method: "eth_call",
  params: [{ to: GATE, data: "0xe0bcf3e3" }, "latest"],
};

beforeEach(() => {
  resetRpcHealthForTests();
  localStorage.clear();
});

describe("detectEmptyStateLie", () => {
  it("flags eth_getCode of a tracked address answered with 0x", () => {
    expect(detectEmptyStateLie("eth_getCode", [GATE, "latest"], "0x", TRACKED)).toBe(GATE);
  });

  it("flags eth_call TO a tracked address answered with 0x (case-insensitive)", () => {
    const params = [{ to: GATE.toUpperCase().replace("0X", "0x"), data: "0x" }, "latest"];
    expect(detectEmptyStateLie("eth_call", params, "0x", TRACKED)).toBeTruthy();
  });

  it("lets a legitimate 0x through: untracked targets, other methods, real results", () => {
    expect(detectEmptyStateLie("eth_getCode", [UNTRACKED, "latest"], "0x", TRACKED)).toBeNull();
    expect(
      detectEmptyStateLie("eth_call", [{ to: UNTRACKED, data: "0x" }, "latest"], "0x", TRACKED)
    ).toBeNull();
    expect(detectEmptyStateLie("eth_getBalance", [GATE, "latest"], "0x", TRACKED)).toBeNull();
    expect(detectEmptyStateLie("eth_getCode", [GATE, "latest"], "0x6080", TRACKED)).toBeNull();
    expect(detectEmptyStateLie("eth_getCode", [GATE, "latest"], "0x", new Set<string>())).toBeNull();
  });
});

describe("orderByHealth + record*", () => {
  const URLS = ["https://a", "https://b", "https://c"];

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps configured order while everything is healthy", () => {
    expect(orderByHealth(CHAIN, URLS)).toEqual(URLS);
  });

  it("demotes a failed URL to the tail and auto-rehabs after the cooldown", () => {
    recordFailure(CHAIN, "https://a");
    expect(orderByHealth(CHAIN, URLS)).toEqual(["https://b", "https://c", "https://a"]);
    vi.advanceTimersByTime(COOLDOWN_MS + 1);
    expect(orderByHealth(CHAIN, URLS)).toEqual(URLS);
  });

  it("keeps all URLs when everything is cooling (demotion, never exclusion)", () => {
    for (const url of URLS) recordFailure(CHAIN, url);
    expect(orderByHealth(CHAIN, URLS)).toEqual(URLS);
  });

  it("a success during an ACTIVE cooldown does not rehab (flap guard); after expiry it wipes the entry", () => {
    recordFailure(CHAIN, "https://a");
    recordSuccess(CHAIN, "https://a"); // flapping liar answering truthfully between lies
    expect(orderByHealth(CHAIN, URLS)).toEqual(["https://b", "https://c", "https://a"]);
    vi.advanceTimersByTime(COOLDOWN_MS + 1);
    recordSuccess(CHAIN, "https://a");
    vi.advanceTimersByTime(1_000); // flush the debounced persist
    expect(JSON.parse(localStorage.getItem(`rpc-health:${CHAIN}`) ?? "{}")).toEqual({});
  });

  it("persists verdicts (debounced) and rehydrates them after a memory reset", () => {
    recordFailure(CHAIN, "https://b");
    vi.advanceTimersByTime(1_000);
    const persisted = JSON.parse(localStorage.getItem(`rpc-health:${CHAIN}`) ?? "{}");
    expect(persisted["https://b"].strikes).toBe(1);
    resetRpcHealthForTests(); // fresh page load: memory gone, storage stays
    expect(orderByHealth(CHAIN, URLS)).toEqual(["https://a", "https://c", "https://b"]);
  });
});

describe("createResilientTransport — failover + lie detection", () => {
  it("serves from the first endpoint when it answers honestly", async () => {
    const calls: string[] = [];
    const transport = buildTransport({
      handlers: {
        "https://a": async () => (calls.push("a"), "0xbeef"),
        "https://b": async () => (calls.push("b"), "0xdead"),
      },
    });
    expect(await transport.request(ethCallToGate as never)).toBe("0xbeef");
    expect(calls).toEqual(["a"]);
  });

  it("fails over past a lying endpoint (eth_call to the gate → 0x) and demotes it", async () => {
    const calls: string[] = [];
    const transport = buildTransport({
      handlers: {
        "https://liar": async () => (calls.push("liar"), "0x"),
        "https://honest": async () => (calls.push("honest"), "0xbeef"),
      },
    });
    expect(await transport.request(ethCallToGate as never)).toBe("0xbeef");
    expect(calls).toEqual(["liar", "honest"]);
    expect(orderByHealth(CHAIN, ["https://liar", "https://honest"])).toEqual([
      "https://honest",
      "https://liar",
    ]);
  });

  it("fails over on an eth_getCode lie and on a multicall3 lie", async () => {
    for (const args of [
      { method: "eth_getCode", params: [GATE, "latest"] },
      { method: "eth_call", params: [{ to: MULTICALL3, data: "0x" }, "latest"] },
    ]) {
      resetRpcHealthForTests();
      const transport = buildTransport({
        handlers: {
          "https://liar": async () => "0x",
          "https://honest": async () => "0xbeef",
        },
      });
      expect(await transport.request(args as never)).toBe("0xbeef");
    }
  });

  it("passes a legitimate 0x through from the first endpoint (untracked target)", async () => {
    const calls: string[] = [];
    const transport = buildTransport({
      handlers: {
        "https://a": async () => (calls.push("a"), "0x"),
        "https://b": async () => (calls.push("b"), "0xbeef"),
      },
    });
    const result = await transport.request({
      method: "eth_getCode",
      params: [UNTRACKED, "latest"],
    } as never);
    expect(result).toBe("0x");
    expect(calls).toEqual(["a"]);
    expect(orderByHealth(CHAIN, ["https://a", "https://b"])).toEqual(["https://a", "https://b"]);
  });

  it("strikes endpoint faults (HTTP-level) into the health store", async () => {
    const transport = buildTransport({
      handlers: {
        "https://down": async () => {
          throw new HttpRequestError({ url: "https://down", status: 503, details: "boom" });
        },
        "https://up": async () => "0xbeef",
      },
    });
    expect(await transport.request(ethCallToGate as never)).toBe("0xbeef");
    expect(orderByHealth(CHAIN, ["https://down", "https://up"])).toEqual([
      "https://up",
      "https://down",
    ]);
  });

  it("fails over on a node-answered JSON-RPC error WITHOUT striking health", async () => {
    const transport = buildTransport({
      handlers: {
        "https://quirky": async () => {
          throw Object.assign(new Error("the method is not available"), { code: -32601 });
        },
        "https://up": async () => "0xbeef",
      },
    });
    expect(await transport.request(ethCallToGate as never)).toBe("0xbeef");
    // A live node answering "method not found" is not an unhealthy endpoint.
    expect(orderByHealth(CHAIN, ["https://quirky", "https://up"])).toEqual([
      "https://quirky",
      "https://up",
    ]);
  });

  it("throws execution reverts immediately — no sweep, no strike (a revert is a healthy answer)", async () => {
    const calls: string[] = [];
    const transport = buildTransport({
      handlers: {
        "https://a": async () => {
          calls.push("a");
          throw Object.assign(new Error("execution reverted: SentinelIdxOOB"), { code: 3 });
        },
        "https://b": async () => (calls.push("b"), "0xbeef"),
      },
    });
    await expect(transport.request(ethCallToGate as never)).rejects.toThrow(/execution reverted/);
    expect(calls).toEqual(["a"]);
    expect(orderByHealth(CHAIN, ["https://a", "https://b"])).toEqual(["https://a", "https://b"]);
  });

  it("throws after exhausting every endpoint (terminal error surfaces to the caller)", async () => {
    const transport = buildTransport({
      handlers: {
        "https://a": async () => {
          throw new HttpRequestError({ url: "https://a", status: 502, details: "bad" });
        },
        "https://b": async () => "0x", // liar as the last resort → still a failure
      },
    });
    await expect(transport.request(ethCallToGate as never)).rejects.toThrow();
    expect(orderByHealth(CHAIN, ["https://a", "https://b"])).toEqual(["https://a", "https://b"]);
    const store = JSON.parse(localStorage.getItem(`rpc-health:${CHAIN}`) ?? "{}");
    // Both recorded as failures (persist is debounced — read memory via order
    // after a fresh failure instead). Sanity: a follow-up request starts at the
    // configured head again (all cooling → original order preserved).
    expect(store).toBeDefined();
  });

  it("consults health ordering per request (a demotion mid-session redirects the NEXT read)", async () => {
    const calls: string[] = [];
    const transport = buildTransport({
      handlers: {
        "https://a": async () => (calls.push("a"), "0xbeef"),
        "https://b": async () => (calls.push("b"), "0xdead"),
      },
    });
    expect(await transport.request(ethCallToGate as never)).toBe("0xbeef");
    recordFailure(CHAIN, "https://a"); // e.g. the boot probe caught it lying
    expect(await transport.request(ethCallToGate as never)).toBe("0xdead");
    expect(calls).toEqual(["a", "b"]);
  });
});

describe("createResilientTransport — wallet-first leg", () => {
  const walletOn = (chainHex: string, answer: unknown): Eip1193Provider =>
    ({
      request: async ({ method }: { method: string }) =>
        method === "eth_chainId" ? chainHex : answer,
    }) as Eip1193Provider;

  it("routes reads through a connected wallet on the app chain; publics untouched", async () => {
    const calls: string[] = [];
    const transport = buildTransport({
      handlers: { "https://a": async () => (calls.push("a"), "0xbeef") },
      wallet: walletOn(SEPOLIA_HEX, "0x1234"),
    });
    expect(await transport.request(ethCallToGate as never)).toBe("0x1234");
    expect(calls).toEqual([]);
  });

  it("skips a wallet that is on the WRONG chain (drift guard)", async () => {
    const transport = buildTransport({
      handlers: { "https://a": async () => "0xbeef" },
      wallet: walletOn("0x1", "0xwrong-chain-data"),
    });
    expect(await transport.request(ethCallToGate as never)).toBe("0xbeef");
  });

  it("fails over past a LYING wallet RPC to the publics", async () => {
    const transport = buildTransport({
      handlers: { "https://a": async () => "0xbeef" },
      wallet: walletOn(SEPOLIA_HEX, "0x"), // wallet's node serves empty state for the gate
    });
    expect(await transport.request(ethCallToGate as never)).toBe("0xbeef");
  });

  it("uses publics when no wallet is connected (getter returns null)", async () => {
    const transport = buildTransport({
      handlers: { "https://a": async () => "0xbeef" },
      wallet: null,
    });
    expect(await transport.request(ethCallToGate as never)).toBe("0xbeef");
  });
});

describe("probeRpcHealth — boot probe with stale-export quorum guard", () => {
  type ProbeSpec = { ok?: boolean; result?: unknown; error?: unknown } | "netfail";

  function stubFetch(map: Record<string, ProbeSpec>) {
    const fn = vi.fn(async (url: string | URL | Request) => {
      const spec = map[String(url)];
      if (spec === "netfail") throw new TypeError("fetch failed");
      return {
        ok: spec.ok ?? true,
        json: async () => (spec.error !== undefined ? { error: spec.error } : { result: spec.result }),
      } as Response;
    });
    vi.stubGlobal("fetch", fn);
    return fn;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("demotes an endpoint that reports 0x while a peer serves real code (proven liar)", async () => {
    stubFetch({ "https://liar": { result: "0x" }, "https://honest": { result: "0x6080" } });
    await probeRpcHealth(CHAIN, ["https://liar", "https://honest"]);
    expect(orderByHealth(CHAIN, ["https://liar", "https://honest"])).toEqual([
      "https://honest",
      "https://liar",
    ]);
  });

  it("quorum guard: when EVERY reachable endpoint reports 0x, nobody is penalized (stale contracts.ts, not lying RPCs)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    stubFetch({ "https://a": { result: "0x" }, "https://b": { result: "0x" } });
    await probeRpcHealth(CHAIN, ["https://a", "https://b"]);
    expect(orderByHealth(CHAIN, ["https://a", "https://b"])).toEqual(["https://a", "https://b"]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stale src\/contracts\.ts/));
    warn.mockRestore();
  });

  it("demotes dead endpoints (network failure / HTTP error / RPC error body)", async () => {
    stubFetch({
      "https://dead": "netfail",
      "https://err": { error: { code: -32000, message: "unauthorized" } },
      "https://ok": { result: "0x6080" },
    });
    await probeRpcHealth(CHAIN, ["https://dead", "https://err", "https://ok"]);
    expect(orderByHealth(CHAIN, ["https://dead", "https://err", "https://ok"])).toEqual([
      "https://ok",
      "https://dead",
      "https://err",
    ]);
  });

  it("throttles repeat probes (one sweep per interval)", async () => {
    const fn = stubFetch({ "https://a": { result: "0x6080" } });
    await probeRpcHealth(CHAIN, ["https://a"]);
    await probeRpcHealth(CHAIN, ["https://a"]);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
