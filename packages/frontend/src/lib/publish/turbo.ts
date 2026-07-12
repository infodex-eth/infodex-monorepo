// Turbo SDK wrapper for the publish flow.
//
// Per M7 of `LISTING_FLOW_ROADMAP.md` and the spec `docs/listing-creation-flow.md`,
// the burner pays its own Turbo balance: there is no credit sharing from the
// wallet (would add a third wallet popup) and no bundled-in-`executeBatch`
// top-up (Turbo's Payment Service validates the OUTER tx's `to` field against
// its hosted ETH wallet and parses the destination-memo from the OUTER
// `tx.data` — both of which `proxy.executeBatch` calldata fails by construction).
// The only mechanic that preserves the burner architecture's "wallet signs
// exactly two things" invariant is a standalone burner-signed L1 top-up tx
// with `data = hexlify(toUtf8Bytes("turboCreditDestinationAddress=" + burnerEOA))`.
// See M7 §"Why not bundled" in the roadmap for the underlying SDK +
// Payment-Service code references.
//
// Bundle handling — `@ardrive/turbo-sdk` plus its transitive `@dha-team/arbundles`
// is multi-MB. M7 mirrors M6's chunk-splitting precedent: `vite.config.ts`
// adds a `turbo-sdk` manualChunks entry covering both, and this module
// accesses the SDK via a dynamic `import("@ardrive/turbo-sdk/web")` so non-publish
// pages don't pay the cost.

import { generatePrivateKey } from "viem/accounts";

import { featuresFor } from "@/lib/chain-config";
import { errMessage } from "@/lib/fmt";

type SdkModule = typeof import("@ardrive/turbo-sdk/web");
type TurboAuthenticatedClient = ReturnType<SdkModule["TurboFactory"]["authenticated"]>;

const TURBO_TOKEN = "ethereum" as const;

/** Memo prefix the Payment Service regex-matches against the top-up tx's
 *  UTF-8-decoded `data` field. Exported as a stable constant so the byte-
 *  for-byte determinism test pins this verbatim. */
export const TURBO_DESTINATION_MEMO_PREFIX = "turboCreditDestinationAddress=";

let _sdkLoader: () => Promise<SdkModule> = () => import("@ardrive/turbo-sdk/web");

/** Test seam — replaces the SDK loader and clears the auth-client +
 *  payment-wallet caches. Production code never calls this. */
export function _setSdkLoaderForTesting(loader: () => Promise<SdkModule>): void {
  _sdkLoader = loader;
  _authClientCache = null;
  _paymentWalletCache.clear();
  _freeUploadLimitCache = null;
}

/** Test seam — clears the auth-client, payment-wallet, and free-upload-limit
 *  caches. */
export function _resetTurboCachesForTesting(): void {
  _authClientCache = null;
  _paymentWalletCache.clear();
  _freeUploadLimitCache = null;
}

/** Why billable Turbo ops fail on a chain with `turboEnabled` but no Payment
 *  Service URL (Sepolia since ArDrive's dev service went DNS-dead, 2026-07).
 *  Exported so tests + UI can pin the exact copy the publish status panel
 *  surfaces. */
export const TURBO_PAYMENT_UNAVAILABLE_MSG =
  "Turbo's Payment Service is unavailable on this network — ArDrive's testnet " +
  "service (payment.ardrive.dev) has been DNS-dead since 2026-07 with no " +
  "successor. Uploads within the free tier (~105 KiB per item) still work; " +
  "set VITE_TURBO_PAYMENT_URL when a replacement ships.";

function paymentBaseFor(chainId: number): string {
  const features = featuresFor(chainId);
  if (!features.turboEnabled) throw new Error(`Turbo not enabled for chainId ${chainId}`);
  // turboEnabled without a Payment Service base = uploads work, payment
  // features don't (Sepolia's default since the payment.ardrive.dev outage).
  if (!features.turboPaymentBaseUrl) throw new Error(TURBO_PAYMENT_UNAVAILABLE_MSG);
  return features.turboPaymentBaseUrl;
}

/** Rethrow a Payment-Service failure with the service URL + operation named.
 *  WebKit reports a network-level fetch failure as a bare `TypeError: Load
 *  failed` (Chromium: `Failed to fetch`), and the publish status panel
 *  surfaces `err.message` verbatim — undiagnosable without this context, as
 *  when payment.ardrive.dev dropped out of DNS (2026-07). */
async function withPaymentService<T>(
  base: string,
  op: string,
  fn: () => Promise<T>
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw new Error(`Turbo payment service ${base} failed (${op}): ${errMessage(e)}`, {
      cause: e,
    });
  }
}

let _authClientCache: { key: string; client: TurboAuthenticatedClient } | null = null;

async function getAuthenticated({
  burnerPrivateKeyHex,
  chainId,
}: {
  burnerPrivateKeyHex: `0x${string}`;
  chainId: number;
}): Promise<TurboAuthenticatedClient> {
  if (!featuresFor(chainId).turboEnabled) {
    throw new Error(`Turbo not enabled for chainId ${chainId}`);
  }
  const key = `${burnerPrivateKeyHex.toLowerCase()}|${chainId}`;
  if (_authClientCache?.key === key) return _authClientCache.client;
  const sdk = await _sdkLoader();
  const client = sdk.TurboFactory.authenticated({
    privateKey: burnerPrivateKeyHex,
    token: TURBO_TOKEN,
    paymentServiceConfig: { url: paymentBaseFor(chainId) },
  });
  _authClientCache = { key, client };
  return client;
}

const _paymentWalletCache = new Map<string, Promise<{ ethereum: `0x${string}` }>>();

/** Fetch the Payment Service's Ethereum hosted-wallet address from
 *  `GET {paymentBase}/info`. Memoised per chain because the value is
 *  stable across the session. Exposed because M11/M12 thread the address
 *  into `buildTopUpTx({ to })`. */
export async function getTurboPaymentWallet({
  chainId,
}: {
  chainId: number;
}): Promise<{ ethereum: `0x${string}` }> {
  const base = paymentBaseFor(chainId);
  const existing = _paymentWalletCache.get(base);
  if (existing) return existing;
  const promise = (async () => {
    const resp = await withPaymentService(base, "info", () => fetch(`${base}/info`));
    if (!resp.ok) throw new Error(`Turbo /info ${base} -> HTTP ${resp.status}`);
    const data = (await resp.json()) as { addresses?: Record<string, string> };
    const eth = data?.addresses?.ethereum;
    if (typeof eth !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(eth)) {
      throw new Error(`Turbo /info ${base} missing addresses.ethereum`);
    }
    return { ethereum: eth.toLowerCase() as `0x${string}` };
  })().catch((e) => {
    // Don't cache failures — next caller should retry.
    _paymentWalletCache.delete(base);
    throw e;
  });
  _paymentWalletCache.set(base, promise);
  return promise;
}

/** Eagerly download the `turbo-sdk` chunk (and pre-fetch the Payment Service's
 *  hosted-wallet address) so the publish flow's first Turbo call doesn't pay
 *  the multi-MB chunk download. Needs no burner key. Best-effort — callers
 *  fire-and-forget. */
export async function warmTurboSdk({ chainId }: { chainId: number }): Promise<void> {
  if (!featuresFor(chainId).turboEnabled) return;
  await _sdkLoader();
  // No Payment Service on this chain (Sepolia since 2026-07) — skip the
  // hosted-wallet prefetch: a doomed fetch would only log browser-level
  // network errors on every publish-page mount.
  if (!featuresFor(chainId).turboPaymentBaseUrl) return;
  await getTurboPaymentWallet({ chainId }).catch(() => undefined);
}

/** Turbo upload service `/info`. Both chains use the default upload service
 *  (`getAuthenticated` leaves `uploadServiceConfig` empty), so the free-tier
 *  ceiling is read from here regardless of chainId. */
const UPLOAD_INFO_URL = "https://upload.ardrive.io/info";

/** Conservative fallback when `/info` can't be read. Smaller than the live
 *  `freeUploadLimitBytes` (107520 at time of writing), so a transient fetch
 *  failure only ever funds MORE often — never WRONGLY skips funding. */
const FREE_UPLOAD_LIMIT_FALLBACK_BYTES = 100 * 1024;

/** Shave a margin off the advertised free limit so an item sitting right on
 *  the boundary (or a few bytes of size drift) is funded rather than
 *  optimistically skipped. */
const FREE_TIER_SAFETY_MARGIN_BYTES = 1024;

let _freeUploadLimitCache: Promise<number> | null = null;

/** The upload service's advertised free-tier ceiling in bytes
 *  (`freeUploadLimitBytes` from `/info`). Memoised per session. On ANY failure
 *  resolves to `FREE_UPLOAD_LIMIT_FALLBACK_BYTES` and does NOT cache the
 *  fallback (so the next caller retries). The free tier is honoured for the
 *  authenticated `uploadSignedDataItem` path the publish flow uses, so an item
 *  below this needs no Turbo balance at all. */
export async function getFreeUploadLimitBytes({ chainId }: { chainId: number }): Promise<number> {
  void chainId; // both chains use the default upload service today
  if (_freeUploadLimitCache) return _freeUploadLimitCache;
  const promise = (async () => {
    const resp = await fetch(UPLOAD_INFO_URL);
    if (!resp.ok) throw new Error(`Turbo upload /info -> HTTP ${resp.status}`);
    const data = (await resp.json()) as { freeUploadLimitBytes?: unknown };
    const limit = data?.freeUploadLimitBytes;
    if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
      throw new Error(`Turbo upload /info missing freeUploadLimitBytes`);
    }
    return limit;
  })().catch(() => {
    // Don't cache the fallback — a transient failure should retry next call.
    _freeUploadLimitCache = null;
    return FREE_UPLOAD_LIMIT_FALLBACK_BYTES;
  });
  _freeUploadLimitCache = promise;
  return promise;
}

/** Sum the upload-cost winc for a set of data items, charging ONLY for items
 *  that exceed the free-tier gate. `getUploadCosts` returns GROSS winc with no
 *  free-tier awareness, so a naive sum funds even sub-limit listings; Turbo
 *  honours the free tier on the authenticated upload path the publish flow
 *  uses, so items at or below the gate cost nothing. When every item fits free
 *  this returns `{ winc: 0n }` with NO network call → no top-up tx, no credit
 *  poll. M11 calls this with the four pre-signed data items' byte lengths. */
export async function getCost({
  items,
  burnerPrivateKeyHex,
  chainId,
}: {
  items: { byteCount: number }[];
  burnerPrivateKeyHex: `0x${string}`;
  chainId: number;
}): Promise<{ winc: bigint }> {
  const freeLimit = await getFreeUploadLimitBytes({ chainId });
  const gate = freeLimit - FREE_TIER_SAFETY_MARGIN_BYTES;
  const billable = items.filter((i) => i.byteCount > gate);
  if (billable.length === 0) return { winc: 0n };
  const client = await getAuthenticated({ burnerPrivateKeyHex, chainId });
  const responses = await withPaymentService(paymentBaseFor(chainId), "getUploadCosts", () =>
    client.getUploadCosts({ bytes: billable.map((i) => i.byteCount) })
  );
  const total = responses.reduce((sum, r) => sum + BigInt(r.winc), 0n);
  return { winc: total };
}

/** Read the burner's own Turbo credit balance. Polled by M14 while waiting
 *  for `submitFundTransaction` crediting (`minConfirmations >= 5`). */
export async function getBalance({
  burnerAddress,
  burnerPrivateKeyHex,
  chainId,
}: {
  burnerAddress: `0x${string}`;
  burnerPrivateKeyHex: `0x${string}`;
  chainId: number;
}): Promise<{ winc: bigint }> {
  const client = await getAuthenticated({ burnerPrivateKeyHex, chainId });
  const resp = await withPaymentService(paymentBaseFor(chainId), "getBalance", () =>
    client.getBalance(burnerAddress)
  );
  return { winc: BigInt(resp.winc) };
}

/** Build the raw outer-tx fields for a Turbo top-up. The burner signs and
 *  broadcasts this as a STANDALONE L1 tx — bundling inside `executeBatch`
 *  is mechanically impossible (Payment Service reads `tx.to` and
 *  `utf8Decode(tx.data)` from the outer tx). */
export function buildTopUpTx({
  amountWei,
  destinationAddress,
  paymentWallet,
}: {
  amountWei: bigint;
  /** Recipient encoded in `tx.data` — the burner address Turbo should
   *  credit. Not validated for checksum; lowercase or mixed-case both
   *  pass the Payment Service's regex. */
  destinationAddress: `0x${string}`;
  /** Turbo's hosted ETH wallet (`tx.to`). Sourced from
   *  `getTurboPaymentWallet({chainId})`. */
  paymentWallet: `0x${string}`;
}): { to: `0x${string}`; value: bigint; data: `0x${string}` } {
  const memo = TURBO_DESTINATION_MEMO_PREFIX + destinationAddress;
  const bytes = new TextEncoder().encode(memo);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
  return {
    to: paymentWallet,
    value: amountWei,
    data: `0x${hex}` as `0x${string}`,
  };
}

/** Notify Turbo's Payment Service that a top-up tx is on-chain. The endpoint
 *  is unauthenticated and idempotent: chain state is the source of truth, so
 *  resubmitting the same `txId` is safe (M14 resume path leans on this). */
export async function submitFundTransaction({
  txId,
  burnerPrivateKeyHex,
  chainId,
}: {
  txId: string;
  burnerPrivateKeyHex: `0x${string}`;
  chainId: number;
}): Promise<void> {
  const client = await getAuthenticated({ burnerPrivateKeyHex, chainId });
  await withPaymentService(paymentBaseFor(chainId), "submitFundTransaction", () =>
    client.submitFundTransaction({ txId })
  );
}

/** Turbo upload service base. Both chains use the default (prod) service —
 *  `getAuthenticated` leaves `uploadServiceConfig` empty (see UPLOAD_INFO_URL,
 *  same host). */
const UPLOAD_SERVICE_URL = "https://upload.ardrive.io";

/** Upload a pre-signed ANS-104 data item. M14 calls this four times per listing
 *  in the spec order.
 *
 *  A pre-signed data item is self-authenticating: we POST the raw bytes and the
 *  owner (the burner, recovered from the item's signature) is charged from its
 *  Turbo balance server-side — no auth header, no SDK client, no `paidBy`.
 *
 *  Critically we send a BUFFERED `Blob` body, never a `ReadableStream`: WebKit
 *  (Safari + every iOS in-app webview, e.g. MetaMask's dapp browser) rejects
 *  streaming request bodies, which is exactly why the SDK's
 *  `uploadSignedDataItem` — it streams unless a User-Agent sniff says Safari —
 *  fails inside wallet in-app browsers. A buffered body works in every browser
 *  and costs nothing here: the bytes are already fully in memory. Endpoint +
 *  headers mirror @ardrive/turbo-sdk's TurboUnauthenticatedUploadService. */
export async function uploadDataItem({
  signedBytes,
  label = "",
}: {
  signedBytes: Uint8Array;
  /** Optional caller tag (e.g. "evidence-artifact") surfaced in failure logs so
   *  a rejected upload can be traced to the item it came from. */
  label?: string;
}): Promise<{ id: string; winc: string; dataCaches: string[]; fastFinalityIndexes: string[] }> {
  const endpoint = `${UPLOAD_SERVICE_URL}/v1/tx/${TURBO_TOKEN}`;
  // `new Uint8Array(...)` re-wraps the bytes in a plain ArrayBuffer-backed view
  // (a valid BlobPart/BufferSource), mirroring the Turbo SDK's own `toFetchBody`.
  const body = new Blob([new Uint8Array(signedBytes)]);

  let lastErr: unknown;
  // Mirror the SDK's small retry on transient failures — Turbo's optimistic
  // cache can 503 briefly during warm-up. A 4xx (e.g. insufficient balance)
  // fails fast. A Blob body is re-readable, so retries reuse it safely.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 600 * attempt));
    let resp: Response;
    try {
      resp = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body,
      });
    } catch (e) {
      console.error("[turbo] uploadDataItem network error", {
        label,
        attempt: attempt + 1,
        endpoint,
        requestBytes: signedBytes.byteLength,
        error: e,
      });
      lastErr = e; // network blip — retry
      continue;
    }
    if (resp.ok) {
      // Turbo's optimistic cache occasionally returns a 2xx whose body is a
      // PLAIN-TEXT rejection (e.g. "Data item ... is not valid") during warm-up,
      // not the JSON envelope. A blind `resp.json()` here throws a cryptic
      // `SyntaxError: Unexpected token 'D'` that escapes the retry loop and
      // crashes the upload. Read once as text and parse defensively; treat an
      // unparseable / id-less 2xx as transient (like a 503) so the retry
      // self-heals, and on exhaustion throw a clear error carrying the real body.
      const text = await resp.text().catch(() => "");
      let parsed:
        | { id?: unknown; winc?: unknown; dataCaches?: unknown; fastFinalityIndexes?: unknown }
        | undefined;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      if (parsed && typeof parsed.id === "string" && parsed.id.length > 0) {
        // `dataCaches` / `fastFinalityIndexes` name the gateways that already
        // hold this item for fast finality (serve-by-id) — the read side uses
        // them to resolve a fresh upload before arweave.net has propagated it.
        // Both may be absent on a minimal 2xx body; default to [] (as the SDK
        // does) so the return shape always holds.
        return {
          id: parsed.id,
          winc: typeof parsed.winc === "string" ? parsed.winc : "0",
          dataCaches: Array.isArray(parsed.dataCaches) ? (parsed.dataCaches as string[]) : [],
          fastFinalityIndexes: Array.isArray(parsed.fastFinalityIndexes)
            ? (parsed.fastFinalityIndexes as string[])
            : [],
        };
      }
      // Turbo replies 202 + plain text "Data item with ID <id> has already been
      // uploaded to this service!" when the SAME (deterministic) data item was
      // already uploaded — re-submitting identical evidence, or a retry after a
      // prior success. The item IS on the service, so this is success, not a
      // failure. Recover the id from the message: `runUploads` consumes the
      // returned id; the evidence flow ignores it (it uses its locally-computed
      // id). A genuine rejection ("Data item ... is not valid") won't match.
      const dup = text.match(/Data item with ID (\S+) has already been uploaded/i);
      if (dup) {
        return { id: dup[1], winc: "0", dataCaches: [], fastFinalityIndexes: [] };
      }
      // 2xx but no usable `id` → transient junk body: record a clear error
      // (truncated body) and retry, mirroring the 503 warm-up path above.
      console.error("[turbo] uploadDataItem failed", {
        label,
        attempt: attempt + 1,
        endpoint,
        status: resp.status,
        ok: resp.ok,
        contentType: resp.headers?.get("content-type") ?? null,
        body: text,
        requestBytes: signedBytes.byteLength,
      });
      lastErr = new Error(
        `Turbo upload ${endpoint} -> HTTP ${resp.status} but no valid data-item id in response body: ${text.slice(0, 300)}`
      );
      continue;
    }
    const detail = await resp.text().catch(() => resp.statusText);
    console.error("[turbo] uploadDataItem failed", {
      label,
      attempt: attempt + 1,
      endpoint,
      status: resp.status,
      ok: resp.ok,
      contentType: resp.headers?.get("content-type") ?? null,
      body: detail,
      requestBytes: signedBytes.byteLength,
    });
    lastErr = new Error(`Turbo upload ${endpoint} -> HTTP ${resp.status}: ${detail}`);
    if (resp.status >= 400 && resp.status < 500) break; // client error — don't retry
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** Turbo's free-tier ceiling: data items whose raw size is below this upload
 *  at zero cost — no winc spent, no balance required. The home-page upload
 *  tester leans on this so an unfunded, ephemeral key can still upload. */
export const FREE_UPLOAD_MAX_BYTES = 100 * 1024;

/** Diagnostic helper for the home-page Turbo tester — NOT part of the burner
 *  publish flow. Signs + uploads a single small file with a FRESH, EPHEMERAL
 *  ethereum key: no burner, no funded balance, no chain/payment config. Since
 *  the file is under `FREE_UPLOAD_MAX_BYTES` Turbo accepts it free, so the
 *  throwaway key never needs credit, and the default (production) upload
 *  service is used (`upload.ardrive.io`, whose `/info` advertises
 *  `turbo-gateway.com` as its retrieval gateway). Returns the ANS-104
 *  data-item id plus the SDK's `dataCaches` / `fastFinalityIndexes` — the
 *  gateways that host it for fast finality. The bytes resolve from
 *  `turbo-gateway.com` by id (`/raw/<id>`) within seconds — the optimistic
 *  cache may 503 briefly first — but from `arweave.net` only after a couple of
 *  minutes' propagation. The real publish flow pays via the burner's own
 *  balance and pre-signs its items (`uploadDataItem`). */
export async function uploadPublicFileFree({
  file,
  contentType,
}: {
  file: File;
  contentType?: string;
}): Promise<{ id: string; dataCaches: string[]; fastFinalityIndexes: string[] }> {
  if (file.size > FREE_UPLOAD_MAX_BYTES) {
    throw new Error(
      `File is ${file.size} bytes; the free tier (and this unfunded test key) ` +
        `only covers uploads under ${FREE_UPLOAD_MAX_BYTES} bytes.`
    );
  }
  const sdk = await _sdkLoader();
  const client = sdk.TurboFactory.authenticated({
    privateKey: generatePrivateKey(),
    token: TURBO_TOKEN,
  });
  const resp = await client.uploadFile({
    file,
    dataItemOpts: contentType
      ? { tags: [{ name: "Content-Type", value: contentType }] }
      : undefined,
  });
  return {
    id: resp.id,
    dataCaches: resp.dataCaches,
    fastFinalityIndexes: resp.fastFinalityIndexes,
  };
}

/** winc → wei conversion, used by M11 to size the wallet's pay-from-wallet
 *  forward (`turboTopUpWei`). The SDK exposes
 *  `getWincForToken({tokenAmount})` (wei → winc); we query a sample wei
 *  amount once per call and invert proportionally. Ceil-rounds so the
 *  burner is never short-funded. */
export async function wincToWei({
  winc,
  burnerPrivateKeyHex,
  chainId,
}: {
  winc: bigint;
  burnerPrivateKeyHex: `0x${string}`;
  chainId: number;
}): Promise<bigint> {
  if (winc <= 0n) return 0n;
  const client = await getAuthenticated({ burnerPrivateKeyHex, chainId });
  // 0.1 ETH sample — big enough that rounding inside the rate oracle is
  // negligible, small enough not to overflow a fiat-priced rate.
  const SAMPLE_WEI = 10n ** 17n;
  const rate = await withPaymentService(paymentBaseFor(chainId), "getWincForToken", () =>
    client.getWincForToken({ tokenAmount: SAMPLE_WEI.toString() })
  );
  const wincForSample = BigInt(rate.winc);
  if (wincForSample <= 0n) throw new Error("Turbo getWincForToken returned non-positive winc");
  return (winc * SAMPLE_WEI + wincForSample - 1n) / wincForSample;
}
