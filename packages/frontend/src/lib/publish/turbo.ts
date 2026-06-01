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
}

/** Test seam — clears only the auth-client and payment-wallet caches. */
export function _resetTurboCachesForTesting(): void {
  _authClientCache = null;
  _paymentWalletCache.clear();
}

function paymentBaseFor(chainId: number): string {
  const url = featuresFor(chainId).turboPaymentBaseUrl;
  if (!url) throw new Error(`Turbo not enabled for chainId ${chainId}`);
  return url;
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
    const resp = await fetch(`${base}/info`);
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
  await getTurboPaymentWallet({ chainId }).catch(() => undefined);
}

/** Sum the upload-cost winc for a set of data items. M11 calls this with
 *  the four pre-signed data items' byte lengths to compute
 *  `costPlusBufferWinc`. */
export async function getCost({
  items,
  burnerPrivateKeyHex,
  chainId,
}: {
  items: { byteCount: number }[];
  burnerPrivateKeyHex: `0x${string}`;
  chainId: number;
}): Promise<{ winc: bigint }> {
  const client = await getAuthenticated({ burnerPrivateKeyHex, chainId });
  const responses = await client.getUploadCosts({ bytes: items.map((i) => i.byteCount) });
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
  const resp = await client.getBalance(burnerAddress);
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
  await client.submitFundTransaction({ txId });
}

/** Upload a pre-signed ANS-104 data item. Authenticated with the burner's
 *  default Turbo balance — no `paidBy`, no `x-paid-by` header, no credit-share
 *  consumption. M14 calls this four times per listing in the spec order. */
export async function uploadDataItem({
  signedBytes,
  burnerPrivateKeyHex,
  chainId,
}: {
  signedBytes: Uint8Array;
  burnerPrivateKeyHex: `0x${string}`;
  chainId: number;
}): Promise<{ id: string; winc: string; dataCaches: string[]; fastFinalityIndexes: string[] }> {
  const client = await getAuthenticated({ burnerPrivateKeyHex, chainId });
  const size = signedBytes.byteLength;
  const resp = await client.uploadSignedDataItem({
    dataItemStreamFactory: () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(signedBytes);
          controller.close();
        },
      }),
    dataItemSizeFactory: () => size,
  });
  // `dataCaches` / `fastFinalityIndexes` name the gateways that already hold
  // this item for fast finality (serve-by-id) — the read side uses them to
  // resolve a fresh upload before arweave.net has propagated it.
  return {
    id: resp.id,
    winc: resp.winc,
    dataCaches: resp.dataCaches,
    fastFinalityIndexes: resp.fastFinalityIndexes,
  };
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
  console.log(resp);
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
  const rate = await client.getWincForToken({ tokenAmount: SAMPLE_WEI.toString() });
  const wincForSample = BigInt(rate.winc);
  if (wincForSample <= 0n) throw new Error("Turbo getWincForToken returned non-positive winc");
  return (winc * SAMPLE_WEI + wincForSample - 1n) / wincForSample;
}
