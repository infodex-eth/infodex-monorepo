// Main-thread client for the FHE Web Worker (`fhe.worker.ts`).
//
// The Zama relayer SDK runs single-threaded TFHE work — the ZK-proof in
// `encrypt`, and the threshold-decrypt in `userDecrypt`. On a page that is
// not cross-origin isolated (which includes the Arweave permaweb deploy,
// where COOP/COEP response headers cannot be set), that work blocks the
// main thread and freezes the UI ("This browser does not support threads…").
// Dispatching the SDK into an app-owned worker keeps the UI responsive in
// BOTH dev and prod (still single-threaded, but off the main thread).
// Behaviour is identical across the two because we deliberately do NOT
// enable cross-origin isolation — what you test in dev is what ships.

export type FheWorkerRequestType =
  | "encrypt"
  | "decrypt-prepare"
  | "decrypt-finish"
  | "public-decrypt"
  | "warmup";

interface PendingEntry {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

let _worker: Worker | null = null;
let _reqSeq = 0;
const _pending = new Map<number, PendingEntry>();
let _workerDisabled = false;

/** Test seam — the in-process path (used by `fhe.test.ts` /
 *  `fhe-recover.test.ts` via `_setSdkLoaderForTesting`) must NOT spawn a
 *  worker: happy-dom has no functioning module Worker, and the suites
 *  assert against the injected mock SDK on the main thread. */
export function _disableFheWorker(): void {
  _workerDisabled = true;
}

/** True when the heavy SDK calls should be dispatched to the worker.
 *  False under the test seam, or where `Worker` is unavailable. */
export function fheWorkerAvailable(): boolean {
  return !_workerDisabled && typeof Worker !== "undefined";
}

function getWorker(): Worker {
  if (_worker) return _worker;
  _worker = new Worker(new URL("./fhe.worker.ts", import.meta.url), { type: "module" });
  _worker.addEventListener("message", (ev: MessageEvent) => {
    const { id, ok, result, error } = ev.data as {
      id: number;
      ok: boolean;
      result?: unknown;
      error?: string;
    };
    const entry = _pending.get(id);
    if (!entry) return;
    _pending.delete(id);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error ?? "FHE worker error"));
  });
  _worker.addEventListener("error", (ev: ErrorEvent) => {
    const err = new Error(`FHE worker crashed: ${ev.message || "unknown error"}`);
    for (const entry of _pending.values()) entry.reject(err);
    _pending.clear();
  });
  return _worker;
}

/** Post a typed request to the worker and await its reply. */
export function callFheWorker<T>(type: FheWorkerRequestType, payload: unknown): Promise<T> {
  const worker = getWorker();
  const id = ++_reqSeq;
  return new Promise<T>((resolve, reject) => {
    _pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    worker.postMessage({ id, type, payload });
  });
}
