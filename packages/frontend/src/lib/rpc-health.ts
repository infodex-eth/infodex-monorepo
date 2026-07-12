// RPC resilience for the read path (2026-07-08 incident remediation).
//
// The incident: free public RPC endpoints intermittently answer HTTP 200 with
// `"result":"0x"` for contract state they can't serve (stateless/unhealthy
// backends behind their load balancers — while reporting the CURRENT block
// height and correct chainId). viem's stock `fallback()` only fails over on
// *errors*, so a successful-but-empty response was delivered as truth,
// exploded later as a decode error, and the UI rendered a wiped marketplace
// ("No listings yet" with 26 listings on-chain). Two of the four configured
// endpoints (drpc, 1rpc) were caught doing this on probe day.
//
// This module provides the three defenses:
//
// 1. **Per-request lie detector.** `mustHaveCodeAddresses(chainId)` lists
//    contracts that provably hold code (every read fn on them returns data).
//    An `eth_getCode` of `"0x"` for one of them, or an `eth_call` to one
//    answered with `"0x"`, is never a real chain state → record the failure
//    and fail over to the next endpoint instead of rendering it.
// 2. **Persisted per-endpoint health.** Failures (lies, HTTP faults, timeouts,
//    rate limits) put an endpoint into a cooldown; `orderByHealth` demotes
//    cooling endpoints to the tail of the try-order (guarded capacity, never
//    hard-excluded — a flapping liar still beats a dead network when
//    everything else already failed). State persists in
//    `localStorage["rpc-health:<chainId>"]` so a fresh page load starts from
//    last-known-good. Cooldowns expire by timestamp — rehab is automatic.
// 3. **Boot probe.** `probeRpcHealth` primes the verdicts at client build with
//    one `eth_getCode` per endpoint, with a quorum guard: if EVERY reachable
//    endpoint reports `"0x"`, the tracked address is genuinely empty (a stale
//    `src/contracts.ts` export, e.g. after a localhost deploy) — that is a
//    config problem, not a lying-RPC problem, so nobody gets penalized.
//
// `createResilientTransport` composes them into the public client's transport:
// wallet-provider-first (independent quota, trustworthy state — with a
// per-request eth_chainId drift guard), then the health-ordered public list.
// It deliberately replaces viem's `fallback({ rank })`: rank's `net_listening`
// ping cannot see state lies — the fastest, most ping-stable endpoint in the
// incident (drpc, 14ms) was the liar, so latency/uptime ranking would promote
// exactly the endpoint we need demoted. Health verdicts from REAL request
// outcomes are the only signal that catches this failure class. (Nesting a
// rank-enabled fallback inside another fallback is also broken on viem 2.49.2:
// the outer re-invokes inner factories per request, spawning a new eternal
// ranking-ping loop each time.)

import {
  ExecutionRevertedError,
  HttpRequestError,
  InternalRpcError,
  LimitExceededRpcError,
  TimeoutError,
  TransactionRejectedRpcError,
  UserRejectedRequestError,
  createTransport,
  http,
  type Transport,
} from "viem";

import { mustHaveCodeAddresses, rpcUrlsFor } from "@/lib/chain-config";

/** Per-attempt HTTP timeout. Bounded well under viem's 10s default so a
 *  hanging endpoint can't stall the whole failover sweep. */
export const REQUEST_TIMEOUT_MS = 6_000;
/** How long a recorded failure demotes an endpoint to the tail. */
export const COOLDOWN_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 4_000;
const PROBE_MIN_INTERVAL_MS = 30_000;
const PERSIST_DEBOUNCE_MS = 500;
const WALLET_CHAIN_CHECK_TIMEOUT_MS = 1_000;

// ---------------------------------------------------------------------------
// Health store — in-memory source of truth, localStorage best-effort persisted.
// Only FAILURE state is tracked (healthy endpoints have no entry): the store
// answers one question — "is this endpoint in cooldown?" — plus `strikes` /
// `okAt` for observability when debugging an incident.
// ---------------------------------------------------------------------------

type HealthEntry = {
  /** Total recorded failures (observability only). */
  strikes: number;
  /** Timestamp of the most recent failure — cooldown anchor. */
  failAt?: number;
  /** Timestamp of the most recent success seen while an entry exists. */
  okAt?: number;
};

const memory = new Map<number, Record<string, HealthEntry>>();
const persistTimers = new Map<number, ReturnType<typeof setTimeout>>();

const storageKey = (chainId: number) => `rpc-health:${chainId}`;

function loadChain(chainId: number): Record<string, HealthEntry> {
  let store = memory.get(chainId);
  if (!store) {
    store = {};
    try {
      const raw = localStorage.getItem(storageKey(chainId));
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === "object") store = parsed as Record<string, HealthEntry>;
    } catch {
      // No storage / corrupt JSON → memory-only session; resilience still works.
    }
    memory.set(chainId, store);
  }
  return store;
}

function schedulePersist(chainId: number): void {
  if (persistTimers.has(chainId)) return;
  persistTimers.set(
    chainId,
    setTimeout(() => {
      persistTimers.delete(chainId);
      try {
        localStorage.setItem(storageKey(chainId), JSON.stringify(memory.get(chainId) ?? {}));
      } catch {
        // Best-effort only.
      }
    }, PERSIST_DEBOUNCE_MS)
  );
}

export function recordFailure(chainId: number, url: string): void {
  const store = loadChain(chainId);
  const entry = (store[url] ??= { strikes: 0 });
  entry.strikes += 1;
  entry.failAt = Date.now();
  schedulePersist(chainId);
}

/** A success never clears an ACTIVE cooldown (a flapping liar answers
 *  truthfully between lies — letting successes rehab it would promote/demote
 *  churn); once the cooldown has expired, a success wipes the stale entry. */
export function recordSuccess(chainId: number, url: string): void {
  const store = loadChain(chainId);
  const entry = store[url];
  if (!entry) return; // healthy default — don't grow noise entries per success
  const now = Date.now();
  if (entry.failAt !== undefined && now - entry.failAt >= COOLDOWN_MS) {
    delete store[url];
  } else {
    entry.okAt = now;
  }
  schedulePersist(chainId);
}

function isCoolingDown(entry: HealthEntry | undefined, now: number): boolean {
  return entry?.failAt !== undefined && now - entry.failAt < COOLDOWN_MS;
}

/** The configured order encodes vetted trust (see `rpcUrls` in chain-config);
 *  health only DEMOTES: endpoints in cooldown move to the tail (in configured
 *  order), everything else keeps its slot. Never returns an empty/shorter
 *  list — a cooling endpoint is still guarded last-resort capacity. */
export function orderByHealth(chainId: number, urls: readonly string[]): string[] {
  const store = loadChain(chainId);
  const now = Date.now();
  const healthy: string[] = [];
  const cooling: string[] = [];
  for (const url of urls) (isCoolingDown(store[url], now) ? cooling : healthy).push(url);
  return [...healthy, ...cooling];
}

/** Test seam: drop all in-memory state and pending persist/probe bookkeeping. */
export function resetRpcHealthForTests(): void {
  memory.clear();
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  probeState.clear();
}

// ---------------------------------------------------------------------------
// Lie detection
// ---------------------------------------------------------------------------

export class RpcStateLieError extends Error {
  /** Offending endpoint URL, or `"wallet"` for the wallet provider leg. */
  readonly endpoint: string;

  constructor(endpoint: string, method: string, target: string) {
    super(
      `RPC endpoint ${endpoint} answered ${method} for ${target} with "0x" — that contract ` +
        `provably holds code, so the endpoint is serving empty state (lying). Failing over.`
    );
    this.name = "RpcStateLieError";
    this.endpoint = endpoint;
  }
}

/**
 * Returns the tracked address a `"0x"` response lies about, or `null` when the
 * response is trustworthy. Only `eth_getCode` of a tracked address and
 * `eth_call` TO a tracked address are provable lies — a legitimate `"0x"`
 * (empty EOA code, calls to untracked contracts) passes through untouched.
 */
export function detectEmptyStateLie(
  method: string,
  params: unknown,
  result: unknown,
  trackedLower: ReadonlySet<string>
): string | null {
  if (result !== "0x" || trackedLower.size === 0) return null;
  let target: unknown;
  if (method === "eth_getCode") {
    target = Array.isArray(params) ? params[0] : undefined;
  } else if (method === "eth_call") {
    target = Array.isArray(params) ? (params[0] as { to?: unknown } | undefined)?.to : undefined;
  } else {
    return null;
  }
  return typeof target === "string" && trackedLower.has(target.toLowerCase()) ? target : null;
}

// ---------------------------------------------------------------------------
// Failover classification
// ---------------------------------------------------------------------------

/** Mirror of viem fallback's `shouldThrow`: errors that must surface to the
 *  caller immediately instead of trying the next endpoint — user rejections
 *  and execution reverts (a revert on node A reverts identically on node B;
 *  sweeping the list would turn every legitimate revert into N round-trips). */
function shouldThrowImmediately(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "number") {
    if (
      code === UserRejectedRequestError.code ||
      code === TransactionRejectedRpcError.code ||
      code === 5000 // CAIP-25 user-rejected
    ) {
      return true;
    }
  }
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === "string" && ExecutionRevertedError.nodeMessage.test(message);
}

/** Errors that indicate the ENDPOINT is unhealthy (→ cooldown), as opposed to
 *  request-specific JSON-RPC answers from a live node (which fail over without
 *  a strike — e.g. a method an endpoint doesn't index). */
function isEndpointFault(err: unknown): boolean {
  if (err instanceof HttpRequestError || err instanceof TimeoutError) return true; // non-2xx / hang
  const code = (err as { code?: unknown } | null)?.code;
  return (
    code === LimitExceededRpcError.code || // -32005 rate limit
    code === InternalRpcError.code || // -32603 node-side failure
    code === 429
  );
}

// ---------------------------------------------------------------------------
// Boot probe
// ---------------------------------------------------------------------------

const probeState = new Map<number, { at: number; inFlight: Promise<void> | null }>();

async function probeOne(url: string, address: string): Promise<"ok" | "empty" | "bad"> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getCode",
        params: [address, "latest"],
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return "bad";
    const body = (await res.json()) as { result?: unknown; error?: unknown } | null;
    if (!body || body.error !== undefined || typeof body.result !== "string") return "bad";
    return body.result === "0x" ? "empty" : "ok";
  } catch {
    return "bad";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Prime per-endpoint health with one `eth_getCode(<first tracked addr>)` per
 * URL so the first real reads start from last-known-good ordering. Throttled
 * (30s) and deduped; no-op on chains with nothing provably deployed
 * (localhost). Endpoints already serving traffic keep feeding the store
 * through the transport, so this only matters at cold start.
 */
export function probeRpcHealth(
  chainId: number,
  urls: readonly string[] = rpcUrlsFor(chainId)
): Promise<void> {
  const tracked = mustHaveCodeAddresses(chainId);
  if (tracked.length === 0 || urls.length === 0) return Promise.resolve();
  let state = probeState.get(chainId);
  if (!state) {
    state = { at: 0, inFlight: null };
    probeState.set(chainId, state);
  }
  if (state.inFlight) return state.inFlight;
  if (Date.now() - state.at < PROBE_MIN_INTERVAL_MS) return Promise.resolve();
  state.at = Date.now();
  const run = (async () => {
    try {
      const verdicts = await Promise.all(urls.map((url) => probeOne(url, tracked[0])));
      const anyOk = verdicts.some((v) => v === "ok");
      if (!anyOk && verdicts.some((v) => v === "empty")) {
        // Quorum guard: every reachable endpoint agrees the address is empty →
        // the address genuinely holds no code on this chain (stale
        // src/contracts.ts export for the selected chain), NOT mass lying.
        console.warn(
          `[rpc-health] every reachable chain-${chainId} endpoint reports no code at ` +
            `${tracked[0]} — likely a stale src/contracts.ts export for this chain, not RPC ` +
            `failure; skipping lie penalties`
        );
      }
      urls.forEach((url, i) => {
        const verdict = verdicts[i];
        if (verdict === "ok") recordSuccess(chainId, url);
        else if (verdict === "bad") recordFailure(chainId, url);
        else if (anyOk) recordFailure(chainId, url); // "empty" while a peer served real code = proven liar
      });
    } finally {
      state.inFlight = null;
    }
  })();
  state.inFlight = run;
  return run;
}

// ---------------------------------------------------------------------------
// Resilient transport
// ---------------------------------------------------------------------------

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    );
  });
}

/** Wallet leg: verify the wallet is ACTUALLY on the app chain (users switch
 *  chains inside the wallet after connect; `chainChanged` events can lag or
 *  never fire — reads through a wrong-chain provider would silently return
 *  wrong-chain data), then forward, then lie-check. `eth_chainId` on injected
 *  providers is answered locally by the extension, so the per-request guard
 *  costs microseconds, not a network round-trip. */
async function walletRequest(
  provider: Eip1193Provider,
  chainId: number,
  method: string,
  params: unknown,
  trackedLower: ReadonlySet<string>
): Promise<unknown> {
  const hex = await withTimeout(
    provider.request({ method: "eth_chainId" }),
    WALLET_CHAIN_CHECK_TIMEOUT_MS,
    "wallet eth_chainId"
  );
  const actual = typeof hex === "string" ? Number.parseInt(hex, 16) : Number.NaN;
  if (actual !== chainId) {
    throw new Error(
      `wallet provider is on chain ${Number.isNaN(actual) ? "unknown" : actual}, app expects ${chainId} — skipping wallet transport`
    );
  }
  const result: unknown = await provider.request({ method, params } as {
    method: string;
    params?: any[];
  });
  const lieTarget = detectEmptyStateLie(method, params, result, trackedLower);
  if (lieTarget) throw new RpcStateLieError("wallet", method, lieTarget);
  return result;
}

export type ResilientTransportOptions = {
  chainId: number;
  /** Public RPC URLs in configured (vetted-trust) order. */
  urls: readonly string[];
  /** Consulted PER REQUEST: return the connected wallet's raw EIP-1193
   *  provider to route reads through it first, or null for publics only.
   *  A per-request lookup means wallet connect/disconnect/chain-switch never
   *  needs a client rebuild (which would reset every `[client]`-keyed feed). */
  getWalletProvider?: () => Eip1193Provider | null;
  /** Test seam — swap the per-URL transport factory. */
  httpFactory?: (url: string) => Transport;
};

/**
 * The read-path transport: wallet-provider leg first (when connected and on
 * the app chain), then the public URLs in health-demoted configured order.
 * Fails over on endpoint errors AND on detected state lies; throws
 * immediately on user rejections / execution reverts (see
 * `shouldThrowImmediately`). Uses ONLY the explicit URLs — no bare `http()`
 * default (M21.0: viem's built-in Sepolia default is thirdweb's endpoint,
 * which caps eth_getLogs at a 10k range). The terminal error is retriable, so
 * the client-level request wrapper (viem `buildRequest`, retryCount 3)
 * re-sweeps the whole order with backoff before giving up.
 */
/** Methods injected wallet providers are known not to serve — MetaMask
 *  answers `eth_maxPriorityFeePerGas` with -32601 AND logs a console error
 *  for every attempt (one per write, via viem's `estimateFeesPerGas`).
 *  Routing these straight to the public URLs skips the doomed round-trip and
 *  the console noise; fallback semantics are unchanged (the public leg
 *  already served them). */
const WALLET_UNSUPPORTED_METHODS: ReadonlySet<string> = new Set(["eth_maxPriorityFeePerGas"]);

export function createResilientTransport(options: ResilientTransportOptions): Transport {
  const { chainId, urls, getWalletProvider, httpFactory } = options;
  const trackedLower: ReadonlySet<string> = new Set(
    mustHaveCodeAddresses(chainId).map((a) => a.toLowerCase())
  );
  const makeHttp =
    httpFactory ?? ((url: string) => http(url, { timeout: REQUEST_TIMEOUT_MS, retryCount: 0 }));
  return ({ chain, retryCount }) => {
    // One inner transport per URL per client (not per request) — keeps viem
    // http's internal batch scheduler and avoids per-call setup.
    const instances = new Map<string, ReturnType<Transport>>();
    const instanceFor = (url: string): ReturnType<Transport> => {
      let instance = instances.get(url);
      if (!instance) {
        instance = makeHttp(url)({ chain, retryCount: 0 });
        instances.set(url, instance);
      }
      return instance;
    };
    return createTransport({
      key: "resilient",
      name: "Health-ordered resilient transport",
      type: "resilient",
      retryCount,
      // viem's EIP1193RequestFn is generic over the (schema-derived) return
      // type, so the implementation must return `any` to satisfy it — same
      // shape viem's own transports use internally.
      async request(args, requestOptions): Promise<any> {
        const { method, params } = args as { method: string; params?: unknown };
        let lastError: unknown;
        const wallet = getWalletProvider?.() ?? null;
        if (wallet && !WALLET_UNSUPPORTED_METHODS.has(method)) {
          try {
            return await walletRequest(wallet, chainId, method, params, trackedLower);
          } catch (err) {
            if (shouldThrowImmediately(err)) throw err;
            lastError = err; // wallet leg records no public-URL health
          }
        }
        for (const url of orderByHealth(chainId, urls)) {
          try {
            const result: unknown = await instanceFor(url).request(
              args as Parameters<ReturnType<Transport>["request"]>[0],
              requestOptions
            );
            const lieTarget = detectEmptyStateLie(method, params, result, trackedLower);
            if (lieTarget) {
              recordFailure(chainId, url);
              lastError = new RpcStateLieError(url, method, lieTarget);
              continue;
            }
            recordSuccess(chainId, url);
            return result;
          } catch (err) {
            if (shouldThrowImmediately(err)) throw err;
            if (isEndpointFault(err)) recordFailure(chainId, url);
            lastError = err;
          }
        }
        throw (
          (lastError as Error | undefined) ??
          new Error(
            `No RPC endpoints configured for chain ${chainId} (and no connected wallet to read through)`
          )
        );
      },
    });
  };
}
