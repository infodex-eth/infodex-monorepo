// Zama relayer-sdk wrapper for the publish flow.
//
// Per the spec (`docs/listing-creation-flow.md`) and M6 of
// `LISTING_FLOW_ROADMAP.md`, each new listing AES-encrypts its private file
// under a freshly-generated 16-byte key (see `aes.ts`), then FHE-encrypts
// that AES key into an `externalEuint128 inputKeyCt` plus an `inputProof`
// that the on-chain `FHE.fromExternal` precompile validates against the
// expected `msg.sender` (the BurnerProxy, after M4).
//
// SDK choice — `@zama-fhe/relayer-sdk@0.4.1`, browser entry `/web`. The
// alternative `@zama-fhe/sdk` is a higher-level token-API layer (ERC-7984,
// still alpha) and does not expose the low-level
// `createEncryptedInput(contract, signer).add128(...).encrypt()` builder
// this milestone needs. The relayer-sdk pin matches `packages/contracts`
// so handle / proof formats stay byte-identical between Hardhat tests and
// the browser path.
//
// Module shape — `getFhevmInstance` memoises one `FhevmInstance` per
// `chainId` so the heavy `initSDK` + `createInstance` round-trip (WASM
// load + multi-MB FHE public-key fetch) only runs once per session.
// `encryptAesKey` (publish) and `publicDecrypt` (court finalize) are the
// public paths-of-use; both dispatch to the FHE worker in production.
//
// Bundle handling — the relayer-sdk plus its transitive `ethers` and two
// WASM blobs (`tfhe_bg.wasm`, `kms_lib_bg.wasm`) is multi-MB. M6 splits
// it into a `fhe-sdk` manualChunk (see `vite.config.ts`) and accesses it
// via a dynamic `import("@zama-fhe/relayer-sdk/web")` so the home /
// listings pages don't pay the cost.

import { featuresFor } from "@/lib/chain-config";
import { AES_KEY_BYTES } from "./aes";
import { _disableFheWorker, callFheWorker, fheWorkerAvailable } from "./fhe-worker-client";

type SdkModule = typeof import("@zama-fhe/relayer-sdk/web");
type FhevmInstance = Awaited<ReturnType<SdkModule["createInstance"]>>;

/** What the SDK accepts as its `network` field. In production this is the
 *  public RPC URL from `rpcUrlsFor(chainId)`; an EIP-1193 provider also
 *  works if the caller wants the SDK's chain reads to share the wallet's
 *  RPC connection. */
export type FheNetwork =
  | string
  | { request: (args: { method: string; params?: unknown[] | object }) => Promise<unknown> };

// NOTE (M23.11 A5): an injected-wallet `network` leg was considered for the FHE
// SDK sites but is INFEASIBLE — `encryptAesKey`, `userDecrypt`, and
// `warmFheInstance` all dispatch `network` across the FHE Web Worker's
// `postMessage` boundary (see `fhe-worker-client.ts`), and an EIP-1193 provider
// carries a `request` function that cannot be structured-cloned (DataCloneError).
// The worker is always present in production, so these sites keep reading the
// worker-safe `rpcUrlsFor(chainId)[0]` string (A5 widens that list for the
// non-worker consumers — `useViem` / `makeFallbackPublicClient` — which DO
// fail over via viem `fallback()`).

let _instancePromise: Promise<FhevmInstance> | null = null;
let _instanceChainId: number | null = null;
let _sdkLoader: () => Promise<SdkModule> = () => import("@zama-fhe/relayer-sdk/web");

/** Test seam — injects a mock SDK without `vi.mock` hoisting gymnastics
 *  and resets the memoised instance. Production code never calls this. */
export function _setSdkLoaderForTesting(loader: () => Promise<SdkModule>): void {
  _sdkLoader = loader;
  _instancePromise = null;
  _instanceChainId = null;
  // Tests drive the SDK directly on the main thread; never spawn a worker.
  _disableFheWorker();
}

/** Throw unless browser-side FHE writes are enabled for this chain (Sepolia
 *  only). Called on the main thread before dispatching to the worker so we
 *  fail fast without loading the multi-MB SDK on an unsupported chain. */
export function assertFheWritesEnabled(chainId: number): void {
  if (!featuresFor(chainId).fheWritesEnabled) {
    throw new Error(`FHE writes are not enabled for chainId ${chainId}`);
  }
}

/** Test seam — clears the memoised instance + chainId without touching
 *  the loader. Useful when a single test wants to assert init-call counts
 *  but keep the same mock SDK across multiple `getFhevmInstance` runs. */
export function _resetFhevmInstanceForTesting(): void {
  _instancePromise = null;
  _instanceChainId = null;
}

/** Lazy, memoised SDK initialiser. First call loads the WASM and fetches
 *  Zama's FHE public-key material (multi-MB, cached server-side and by
 *  the SDK in IndexedDB); subsequent calls within the same session
 *  resolve immediately. Switching chainId mid-session re-initialises. */
export async function getFhevmInstance({
  network,
  chainId,
}: {
  network: FheNetwork;
  chainId: number;
}): Promise<FhevmInstance> {
  assertFheWritesEnabled(chainId);
  if (_instancePromise && _instanceChainId === chainId) return _instancePromise;
  _instanceChainId = chainId;
  const promise = (async () => {
    const sdk = await _sdkLoader();
    await sdk.initSDK();
    return sdk.createInstance({ ...sdk.SepoliaConfig, network });
  })();
  // Never memoise a rejection: a transient relayer / WASM-fetch failure during
  // the page-open warmup would otherwise hand the same rejected promise to
  // every later encrypt in the session (no retry until a full reload).
  promise.catch(() => {
    if (_instancePromise === promise) {
      _instancePromise = null;
      _instanceChainId = null;
    }
  });
  _instancePromise = promise;
  return promise;
}

export type EncryptedAesKey = {
  /** 32-byte handle (0x-prefixed), suitable for the on-chain
   *  `inputKeyCt: bytes32` ABI field. */
  handle: `0x${string}`;
  /** Variable-length input proof (0x-prefixed), suitable for the
   *  on-chain `inputProof: bytes` ABI field. */
  proof: `0x${string}`;
};

function bytesToHex(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) {
    s += bytes[i].toString(16).padStart(2, "0");
  }
  return s;
}

function prefix(bytes: Uint8Array): `0x${string}` {
  return `0x${bytesToHex(bytes)}` as `0x${string}`;
}

/** 16 bytes → bigint, big-endian. Exported so tests can pin the conversion
 *  shape against the SDK's `add128(bigint)` expectation. */
export function keyToBigInt(key: Uint8Array): bigint {
  if (key.length !== AES_KEY_BYTES) {
    throw new Error(`AES key must be ${AES_KEY_BYTES} bytes, got ${key.length}`);
  }
  return BigInt(`0x${bytesToHex(key)}`);
}

/** FHE-encrypt an AES key for submission to `FHEListingsGate.createListing`.
 *
 *  `signerAddress` MUST be the predicted `BurnerProxy` address — after M4
 *  the proxy is `msg.sender` of `createListing`, so the input-proof binds
 *  to the proxy address and `FHE.fromExternal` reverts if encrypted
 *  against the wallet directly. The factory's `predictProxyAddress` is
 *  the canonical source; M11 threads that value through. */
export type EncryptArgs = {
  key: Uint8Array;
  contractAddress: `0x${string}`;
  signerAddress: `0x${string}`;
  network: FheNetwork;
  chainId: number;
};

/** The raw SDK encryption call. Runs inside the worker in production, or
 *  directly on the caller under the test seam (`_setSdkLoaderForTesting`).
 *  Returns the SDK's raw output; callers `prefix(...)` it into hex. */
export async function runEncrypt({
  key,
  contractAddress,
  signerAddress,
  network,
  chainId,
}: EncryptArgs): Promise<{ handles: Uint8Array[]; inputProof: Uint8Array }> {
  const asBigint = keyToBigInt(key);
  const instance = await getFhevmInstance({ network, chainId });
  const built = await instance
    .createEncryptedInput(contractAddress, signerAddress)
    .add128(asBigint)
    .encrypt();
  return { handles: built.handles, inputProof: built.inputProof };
}

export async function encryptAesKey(args: EncryptArgs): Promise<EncryptedAesKey> {
  assertFheWritesEnabled(args.chainId);
  const raw = fheWorkerAvailable()
    ? await callFheWorker<{ handles: Uint8Array[]; inputProof: Uint8Array }>("encrypt", args)
    : await runEncrypt(args);
  return { handle: prefix(raw.handles[0]), proof: prefix(raw.inputProof) };
}

export type PublicDecryptArgs = {
  /** Ballot (or other publicly-decryptable) ciphertext handles. */
  handles: `0x${string}`[];
  network: FheNetwork;
  chainId: number;
};

export type PublicDecryptResult = Awaited<ReturnType<FhevmInstance["publicDecrypt"]>>;

/** The raw SDK public-decryption call. Runs inside the worker in production,
 *  or directly on the caller under the test seam — mirrors `runEncrypt`. */
export async function runPublicDecrypt({
  handles,
  network,
  chainId,
}: PublicDecryptArgs): Promise<PublicDecryptResult> {
  const instance = await getFhevmInstance({ network, chainId });
  return instance.publicDecrypt(handles);
}

/** KMS public decryption (court finalize). Worker-dispatched like every other
 *  SDK op — the worker's own SDK chunk (`web-*.js`) is byte-stable across
 *  deploys, so this path never fetches the main-thread `fhe-sdk` chunk, and
 *  the threshold-decrypt verification never blocks the UI. Payload and result
 *  are hex strings — structured-clone safe. */
export async function publicDecrypt(args: PublicDecryptArgs): Promise<PublicDecryptResult> {
  assertFheWritesEnabled(args.chainId);
  return fheWorkerAvailable()
    ? callFheWorker<PublicDecryptResult>("public-decrypt", args)
    : runPublicDecrypt(args);
}

/** Eagerly initialise the FHE instance — download + compile the WASM and fetch
 *  the multi-MB FHE public key — so a later `encryptAesKey` resolves without
 *  that latency. Mirrors `encryptAesKey`'s dispatch: in production it warms the
 *  WORKER's own memoised instance (the one the encrypt path actually uses, so
 *  the heavy work never touches the main thread); under the test seam it warms
 *  the main-thread instance. Best-effort — callers fire-and-forget. */
export async function warmFheInstance({
  network,
  chainId,
}: {
  network: FheNetwork;
  chainId: number;
}): Promise<void> {
  assertFheWritesEnabled(chainId);
  if (fheWorkerAvailable()) {
    await callFheWorker("warmup", { network, chainId });
  } else {
    await getFhevmInstance({ network, chainId });
  }
}
