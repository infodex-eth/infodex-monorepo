// Tests for src/lib/publish/turbo.ts.
//
// Validated invariants:
// - `buildTopUpTx` produces the EXACT byte shape Turbo's Payment Service
//   regex-matches against — `utf8("turboCreditDestinationAddress=" + addr)`
//   hex-encoded. Bundling inside `executeBatch` is mechanically impossible
//   (the outer-tx `data` must be exactly this UTF-8 memo); a regression of
//   this byte shape would make every top-up tx the burner sends silently
//   uncreditable.
// - The lazy SDK loader runs at most once per session: two consecutive calls
//   to any public function with the same burner+chain go through ONE
//   `TurboFactory.authenticated` invocation.
// - `submitFundTransaction` is idempotent on the client side — calling it
//   twice with the same `txId` invokes the SDK twice without throwing,
//   matching the Payment Service's server-side dedupe semantics so M14's
//   resume path can re-POST without guarding.
// - `getTurboPaymentWallet` fetches `/info`, caches per chain, and validates
//   the returned ethereum address shape. Failures are NOT cached.
// - `wincToWei` ceil-rounds (burner is never short-funded) and short-circuits
//   on a zero/negative target.
// - The chain-config gate throws synchronously on unsupported chains so M11
//   never accidentally routes through here on Hardhat (chainId 31337).
// - Sepolia has `turboEnabled` but NO Payment Service (payment.ardrive.dev
//   DNS-dead since 2026-07, default-disabled in chain-config.ts): billable
//   ops fail fast with `TURBO_PAYMENT_UNAVAILABLE_MSG` and never touch the
//   network; free-tier costing and the SDK warmup keep working.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sepolia, mainnet, localhost } from "viem/chains";
import {
  FREE_UPLOAD_MAX_BYTES,
  TURBO_DESTINATION_MEMO_PREFIX,
  TURBO_PAYMENT_UNAVAILABLE_MSG,
  _resetTurboCachesForTesting,
  _setSdkLoaderForTesting,
  buildTopUpTx,
  getBalance,
  getCost,
  getFreeUploadLimitBytes,
  getTurboPaymentWallet,
  submitFundTransaction,
  uploadDataItem,
  uploadPublicFileFree,
  warmTurboSdk,
  wincToWei,
} from "./turbo";

const BURNER_PK = "0x1111111111111111111111111111111111111111111111111111111111111111" as const;
const BURNER_PK_2 = "0x2222222222222222222222222222222222222222222222222222222222222222" as const;
const BURNER_ADDR = "0xabcdef0123456789abcdef0123456789abcdef01" as const;
const TURBO_WALLET = "0x9999999999999999999999999999999999999999" as const;

type Mocks = {
  authenticated: ReturnType<typeof vi.fn>;
  getUploadCosts: ReturnType<typeof vi.fn>;
  getBalance: ReturnType<typeof vi.fn>;
  submitFundTransaction: ReturnType<typeof vi.fn>;
  uploadSignedDataItem: ReturnType<typeof vi.fn>;
  uploadFile: ReturnType<typeof vi.fn>;
  getWincForToken: ReturnType<typeof vi.fn>;
};

function makeMockSdk(overrides?: Partial<Mocks>): Mocks {
  const getUploadCosts = overrides?.getUploadCosts ?? vi.fn().mockResolvedValue([{ winc: "1000" }]);
  const getBalance = overrides?.getBalance ?? vi.fn().mockResolvedValue({ winc: "500" });
  const submitFundTransaction =
    overrides?.submitFundTransaction ?? vi.fn().mockResolvedValue({ id: "tx-0xabc", status: "pending" });
  const uploadSignedDataItem =
    overrides?.uploadSignedDataItem ??
    vi.fn().mockResolvedValue({
      id: "data-item-id",
      winc: "42",
      dataCaches: ["https://turbo-gateway.com"],
      fastFinalityIndexes: ["https://arweave.net"],
    });
  const uploadFile =
    overrides?.uploadFile ??
    vi.fn().mockResolvedValue({
      id: "free-upload-id",
      winc: "0",
      dataCaches: ["https://turbo-gateway.com"],
      fastFinalityIndexes: ["https://arweave.net"],
    });
  const getWincForToken =
    overrides?.getWincForToken ?? vi.fn().mockResolvedValue({ winc: "1000000", actualTokenAmount: "100000000000000000" });
  const authenticated = vi.fn().mockReturnValue({
    getUploadCosts,
    getBalance,
    submitFundTransaction,
    uploadSignedDataItem,
    uploadFile,
    getWincForToken,
  });
  return {
    authenticated,
    getUploadCosts,
    getBalance,
    submitFundTransaction,
    uploadSignedDataItem,
    uploadFile,
    getWincForToken,
  };
}

function installMockSdk(mocks: Mocks) {
  _setSdkLoaderForTesting(
    async () =>
      ({
        TurboFactory: { authenticated: mocks.authenticated as unknown },
      }) as unknown as typeof import("@ardrive/turbo-sdk/web"),
  );
}

/** URL-aware `/info` stub. The upload service advertises the free-tier limit;
 *  the payment service advertises the hosted wallet. Default free limit is tiny
 *  (1) so `getCost` bills EVERY item — matching the pre-free-tier behavior the
 *  SDK-init / gating / sum tests below assert. */
function stubInfoFetch(freeUploadLimitBytes = 1) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      const body = url.includes("upload.ardrive.io")
        ? { freeUploadLimitBytes }
        : { addresses: { ethereum: TURBO_WALLET } };
      return { ok: true, json: async () => body } as Response;
    }),
  );
}

beforeEach(() => {
  stubInfoFetch();
});

afterEach(() => {
  _resetTurboCachesForTesting();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("buildTopUpTx (byte-for-byte determinism)", () => {
  it("encodes data as utf8 hex of 'turboCreditDestinationAddress=' + address", () => {
    const tx = buildTopUpTx({
      amountWei: 12345n,
      destinationAddress: BURNER_ADDR,
      paymentWallet: TURBO_WALLET,
    });
    // Manual reference: encode the memo with TextEncoder, hex-encode.
    const memo = TURBO_DESTINATION_MEMO_PREFIX + BURNER_ADDR;
    const bytes = new TextEncoder().encode(memo);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
    expect(tx.data).toBe(`0x${hex}`);
    expect(tx.to).toBe(TURBO_WALLET);
    expect(tx.value).toBe(12345n);
  });

  it("matches the SDK's `hexlify(toUtf8Bytes(...))` shape for the memo prefix", () => {
    // `turboCreditDestinationAddress=` is ASCII — each byte literally
    // 0x74, 0x75, 0x72, 0x62, 0x6f, ...
    const tx = buildTopUpTx({
      amountWei: 0n,
      destinationAddress: "0x0000000000000000000000000000000000000000",
      paymentWallet: TURBO_WALLET,
    });
    const expectedPrefixHex = "747572626f43726564697444657374696e6174696f6e416464726573733d"; // "turboCreditDestinationAddress="
    expect(tx.data.startsWith(`0x${expectedPrefixHex}`)).toBe(true);
  });

  it("is deterministic for the same inputs", () => {
    const a = buildTopUpTx({ amountWei: 1n, destinationAddress: BURNER_ADDR, paymentWallet: TURBO_WALLET });
    const b = buildTopUpTx({ amountWei: 1n, destinationAddress: BURNER_ADDR, paymentWallet: TURBO_WALLET });
    expect(a).toEqual(b);
  });

  it("differs across destination addresses (regression: must not stop at the prefix)", () => {
    const a = buildTopUpTx({
      amountWei: 1n,
      destinationAddress: "0x1111111111111111111111111111111111111111",
      paymentWallet: TURBO_WALLET,
    });
    const b = buildTopUpTx({
      amountWei: 1n,
      destinationAddress: "0x2222222222222222222222222222222222222222",
      paymentWallet: TURBO_WALLET,
    });
    expect(a.data).not.toBe(b.data);
  });
});

describe("SDK init memoisation", () => {
  it("invokes TurboFactory.authenticated once across multiple calls", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    await getCost({ items: [{ byteCount: 1024 }], burnerPrivateKeyHex: BURNER_PK, chainId: mainnet.id });
    await getBalance({
      burnerAddress: BURNER_ADDR,
      burnerPrivateKeyHex: BURNER_PK,
      chainId: mainnet.id,
    });
    expect(mocks.authenticated).toHaveBeenCalledTimes(1);
  });

  it("re-initialises when the burner key changes (the cache key discriminates)", async () => {
    // chainId is part of the cache key too, but mainnet is the only chain
    // with a Payment Service since the Sepolia outage — key variance is
    // exercised via the burner key instead.
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    await getCost({ items: [{ byteCount: 1 }], burnerPrivateKeyHex: BURNER_PK, chainId: mainnet.id });
    await getCost({ items: [{ byteCount: 1 }], burnerPrivateKeyHex: BURNER_PK_2, chainId: mainnet.id });
    expect(mocks.authenticated).toHaveBeenCalledTimes(2);
  });

  it("forwards privateKey + token + payment-service URL to TurboFactory.authenticated", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    await getCost({ items: [{ byteCount: 1 }], burnerPrivateKeyHex: BURNER_PK, chainId: mainnet.id });
    expect(mocks.authenticated).toHaveBeenCalledWith({
      privateKey: BURNER_PK,
      token: "ethereum",
      paymentServiceConfig: { url: "https://payment.ardrive.io" },
    });
  });

  it("rejects billable ops on Sepolia (no Payment Service since 2026-07) without SDK init", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    await expect(
      getCost({ items: [{ byteCount: 1 }], burnerPrivateKeyHex: BURNER_PK, chainId: sepolia.id }),
    ).rejects.toThrow(TURBO_PAYMENT_UNAVAILABLE_MSG);
    expect(mocks.authenticated).not.toHaveBeenCalled();
  });
});

describe("chain gating", () => {
  it("throws for chains without Turbo (Hardhat / 31337)", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    await expect(
      getCost({ items: [{ byteCount: 1 }], burnerPrivateKeyHex: BURNER_PK, chainId: localhost.id }),
    ).rejects.toThrow(/Turbo not enabled/i);
    expect(mocks.authenticated).not.toHaveBeenCalled();
  });

  it("throws synchronously on unsupported chains", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    await expect(
      getCost({ items: [{ byteCount: 1 }], burnerPrivateKeyHex: BURNER_PK, chainId: 999999 }),
    ).rejects.toThrow(/Turbo not enabled/i);
  });
});

describe("Sepolia degradation (Payment Service DNS-dead since 2026-07)", () => {
  it("warmTurboSdk still loads the SDK chunk but skips the hosted-wallet prefetch", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(warmTurboSdk({ chainId: sepolia.id })).resolves.toBeUndefined();
    // No /info probe at the dead host — the browser-level network error this
    // used to log on every publish-page mount is the regression under test.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("getBalance rejects with the descriptive unavailable error, no SDK init", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    await expect(
      getBalance({ burnerAddress: BURNER_ADDR, burnerPrivateKeyHex: BURNER_PK, chainId: sepolia.id }),
    ).rejects.toThrow(TURBO_PAYMENT_UNAVAILABLE_MSG);
    expect(mocks.authenticated).not.toHaveBeenCalled();
  });
});

describe("getCost", () => {
  it("sums winc across multiple data items", async () => {
    const mocks = makeMockSdk({
      getUploadCosts: vi.fn().mockResolvedValue([{ winc: "100" }, { winc: "250" }, { winc: "50" }]),
    });
    installMockSdk(mocks);
    const out = await getCost({
      items: [{ byteCount: 1 }, { byteCount: 2 }, { byteCount: 3 }],
      burnerPrivateKeyHex: BURNER_PK,
      chainId: mainnet.id,
    });
    expect(out.winc).toBe(400n);
    expect(mocks.getUploadCosts).toHaveBeenCalledWith({ bytes: [1, 2, 3] });
  });

  it("returns 0n for an empty item list", async () => {
    const mocks = makeMockSdk({ getUploadCosts: vi.fn().mockResolvedValue([]) });
    installMockSdk(mocks);
    const out = await getCost({ items: [], burnerPrivateKeyHex: BURNER_PK, chainId: sepolia.id });
    expect(out.winc).toBe(0n);
  });
});

describe("getCost free-tier skip", () => {
  it("returns 0n with NO SDK call when every item fits the free tier", async () => {
    stubInfoFetch(107520);
    const mocks = makeMockSdk({ getUploadCosts: vi.fn().mockResolvedValue([{ winc: "999" }]) });
    installMockSdk(mocks);
    const out = await getCost({
      items: [{ byteCount: 1024 }, { byteCount: 2048 }, { byteCount: 1100 }, { byteCount: 900 }],
      burnerPrivateKeyHex: BURNER_PK,
      chainId: sepolia.id,
    });
    expect(out.winc).toBe(0n);
    expect(mocks.getUploadCosts).not.toHaveBeenCalled();
    expect(mocks.authenticated).not.toHaveBeenCalled();
  });

  it("bills ONLY the items above the gate (limit − 1024 margin)", async () => {
    stubInfoFetch(107520);
    const mocks = makeMockSdk({ getUploadCosts: vi.fn().mockResolvedValue([{ winc: "777" }]) });
    installMockSdk(mocks);
    const big = 107520; // > gate (107520 − 1024)
    const out = await getCost({
      items: [{ byteCount: 10 }, { byteCount: big }],
      burnerPrivateKeyHex: BURNER_PK,
      chainId: mainnet.id,
    });
    expect(out.winc).toBe(777n);
    expect(mocks.getUploadCosts).toHaveBeenCalledWith({ bytes: [big] });
  });

  it("falls back to a conservative limit when upload /info fails (and does NOT cache it)", async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("upload.ardrive.io")) {
        return { ok: false, status: 503, json: async () => ({}) } as Response;
      }
      return { ok: true, json: async () => ({ addresses: { ethereum: TURBO_WALLET } }) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    // 50 KB < fallback gate (100*1024 − 1024) → free.
    const out = await getCost({
      items: [{ byteCount: 50_000 }],
      burnerPrivateKeyHex: BURNER_PK,
      chainId: sepolia.id,
    });
    expect(out.winc).toBe(0n);
    // The failed /info read is NOT cached → the next getCost re-hits it.
    await getCost({ items: [{ byteCount: 1 }], burnerPrivateKeyHex: BURNER_PK, chainId: sepolia.id });
    const uploadInfoCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes("upload.ardrive.io"),
    );
    expect(uploadInfoCalls.length).toBe(2);
  });

  it("getFreeUploadLimitBytes reads freeUploadLimitBytes from upload /info", async () => {
    stubInfoFetch(107520);
    expect(await getFreeUploadLimitBytes({ chainId: sepolia.id })).toBe(107520);
  });
});

describe("getBalance", () => {
  it("forwards burner address + parses winc as bigint", async () => {
    const mocks = makeMockSdk({ getBalance: vi.fn().mockResolvedValue({ winc: "987654321" }) });
    installMockSdk(mocks);
    const out = await getBalance({ burnerAddress: BURNER_ADDR, burnerPrivateKeyHex: BURNER_PK, chainId: mainnet.id });
    expect(out.winc).toBe(987654321n);
    expect(mocks.getBalance).toHaveBeenCalledWith(BURNER_ADDR);
  });
});

describe("Payment-Service failure context", () => {
  // WebKit reports a network-level fetch failure as a bare `TypeError: Load
  // failed`, which the publish status panel would surface verbatim. Every
  // Payment-Service call must rethrow with the service URL + operation named
  // so an outage (e.g. the payment.ardrive.dev DNS removal) self-diagnoses.
  it("getBalance names the service + operation around a bare network error", async () => {
    const mocks = makeMockSdk({
      getBalance: vi.fn().mockRejectedValue(new TypeError("Load failed")),
    });
    installMockSdk(mocks);
    await expect(
      getBalance({ burnerAddress: BURNER_ADDR, burnerPrivateKeyHex: BURNER_PK, chainId: mainnet.id }),
    ).rejects.toThrow(
      "Turbo payment service https://payment.ardrive.io failed (getBalance): Load failed",
    );
  });

  it("getTurboPaymentWallet names the service around a failed /info fetch (and still doesn't cache)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        if (String(input).includes("payment.ardrive.io")) throw new TypeError("Load failed");
        return { ok: true, json: async () => ({ freeUploadLimitBytes: 1 }) } as Response;
      }),
    );
    await expect(getTurboPaymentWallet({ chainId: mainnet.id })).rejects.toThrow(
      "Turbo payment service https://payment.ardrive.io failed (info): Load failed",
    );
    // Failure not cached — a recovered service answers the next call.
    stubInfoFetch();
    const out = await getTurboPaymentWallet({ chainId: mainnet.id });
    expect(out.ethereum).toBe(TURBO_WALLET.toLowerCase());
  });
});

describe("submitFundTransaction (idempotency)", () => {
  it("re-submitting the same txId does not throw", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    await submitFundTransaction({ txId: "0xdeadbeef", burnerPrivateKeyHex: BURNER_PK, chainId: mainnet.id });
    await submitFundTransaction({ txId: "0xdeadbeef", burnerPrivateKeyHex: BURNER_PK, chainId: mainnet.id });
    expect(mocks.submitFundTransaction).toHaveBeenCalledTimes(2);
    expect(mocks.submitFundTransaction).toHaveBeenNthCalledWith(1, { txId: "0xdeadbeef" });
    expect(mocks.submitFundTransaction).toHaveBeenNthCalledWith(2, { txId: "0xdeadbeef" });
  });
});

describe("uploadDataItem", () => {
  it("POSTs a BUFFERED Blob body (not a stream) to the upload service and parses the response", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: "data-item-id",
          winc: "42",
          dataCaches: ["https://turbo-gateway.com"],
          fastFinalityIndexes: ["https://arweave.net"],
        }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
    const out = await uploadDataItem({ signedBytes: bytes });

    expect(out).toEqual({
      id: "data-item-id",
      winc: "42",
      dataCaches: ["https://turbo-gateway.com"],
      fastFinalityIndexes: ["https://arweave.net"],
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://upload.ardrive.io/v1/tx/ethereum");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["content-type"]).toBe(
      "application/octet-stream",
    );
    // The whole point of the fix: a buffered Blob body, NOT a ReadableStream
    // (which WebKit / iOS in-app webviews reject). Size must match the bytes.
    expect(init.body).toBeInstanceOf(Blob);
    expect((init.body as Blob).size).toBe(7);
  });

  it("retries on a transient 5xx, then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, text: async () => "warming up" })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ id: "id2", winc: "1", dataCaches: [], fastFinalityIndexes: [] }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const out = await uploadDataItem({ signedBytes: new Uint8Array([9]) });
    expect(out.id).toBe("id2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a 2xx whose body is a plain-text rejection, then throws a clear error (not a SyntaxError)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => "Data item 0xabc is not valid" });
    vi.stubGlobal("fetch", fetchMock);

    const promise = uploadDataItem({ signedBytes: new Uint8Array([9]) });
    // The whole point of the fix: a clear error, NOT the cryptic V8 SyntaxError.
    await expect(promise).rejects.toThrow(/no valid data-item id/i);
    await expect(promise).rejects.not.toThrow(/Unexpected token|is not valid JSON/);
    // The clear error carries the server's actual body for diagnostics.
    await expect(promise).rejects.toThrow(/Data item 0xabc is not valid/);
    // A 2xx-junk body is treated as transient, so all 3 attempts are made.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("recovers when a 2xx-junk first attempt is followed by a valid 2xx", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => "Data item ... is not valid" })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ id: "id-ok", winc: "1", dataCaches: [], fastFinalityIndexes: [] }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const out = await uploadDataItem({ signedBytes: new Uint8Array([9]) });
    expect(out.id).toBe("id-ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("treats a 202 'already uploaded' duplicate as success, returning the id from the message", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 202,
      text: async () => "Data item with ID abc-123_XYZ has already been uploaded to this service!",
    });
    vi.stubGlobal("fetch", fetchMock);

    const out = await uploadDataItem({ signedBytes: new Uint8Array([9]) });
    expect(out).toEqual({ id: "abc-123_XYZ", winc: "0", dataCaches: [], fastFinalityIndexes: [] });
    // A duplicate is a terminal success — no retry.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does NOT retry on a 4xx (e.g. insufficient balance) and throws with the status", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 402, text: async () => "insufficient balance" });
    vi.stubGlobal("fetch", fetchMock);

    await expect(uploadDataItem({ signedBytes: new Uint8Array([9]) })).rejects.toThrow(/402/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("wincToWei (rate conversion)", () => {
  it("returns 0n for non-positive winc input (short-circuit, no SDK call)", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    expect(await wincToWei({ winc: 0n, burnerPrivateKeyHex: BURNER_PK, chainId: sepolia.id })).toBe(0n);
    expect(await wincToWei({ winc: -5n, burnerPrivateKeyHex: BURNER_PK, chainId: sepolia.id })).toBe(0n);
    expect(mocks.getWincForToken).not.toHaveBeenCalled();
  });

  it("converts winc → wei using the rate, ceil-rounded", async () => {
    // Rate: 1e17 wei → 1,000,000 winc. So 1 winc = 1e11 wei.
    const mocks = makeMockSdk({
      getWincForToken: vi.fn().mockResolvedValue({ winc: "1000000", actualTokenAmount: "100000000000000000" }),
    });
    installMockSdk(mocks);
    // 1,000,000 winc -> 1e17 wei (exact).
    expect(
      await wincToWei({ winc: 1_000_000n, burnerPrivateKeyHex: BURNER_PK, chainId: mainnet.id }),
    ).toBe(10n ** 17n);
  });

  it("ceil-rounds so the burner is never short-funded", async () => {
    // Rate: 1e17 wei → 3 winc. So 1 winc costs 1e17/3 wei, ceil-rounded.
    const mocks = makeMockSdk({
      getWincForToken: vi.fn().mockResolvedValue({ winc: "3", actualTokenAmount: "100000000000000000" }),
    });
    installMockSdk(mocks);
    const out = await wincToWei({ winc: 1n, burnerPrivateKeyHex: BURNER_PK, chainId: mainnet.id });
    // 1 * 1e17 / 3 = 33333333333333333.33... -> ceil 33333333333333334
    expect(out).toBe(33_333_333_333_333_334n);
  });

  it("throws if the rate oracle returns 0 winc", async () => {
    const mocks = makeMockSdk({
      getWincForToken: vi.fn().mockResolvedValue({ winc: "0", actualTokenAmount: "100000000000000000" }),
    });
    installMockSdk(mocks);
    await expect(
      wincToWei({ winc: 100n, burnerPrivateKeyHex: BURNER_PK, chainId: mainnet.id }),
    ).rejects.toThrow(/non-positive/i);
  });
});

describe("getTurboPaymentWallet", () => {
  beforeEach(() => {
    _resetTurboCachesForTesting();
  });

  it("fetches /info and returns the ethereum address (mainnet → production base)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ addresses: { ethereum: TURBO_WALLET } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const out = await getTurboPaymentWallet({ chainId: mainnet.id });
    expect(out.ethereum).toBe(TURBO_WALLET.toLowerCase());
    expect(fetchMock).toHaveBeenCalledWith("https://payment.ardrive.io/info");
  });

  it("rejects on Sepolia (no Payment Service) without fetching the dead host", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(getTurboPaymentWallet({ chainId: sepolia.id })).rejects.toThrow(
      TURBO_PAYMENT_UNAVAILABLE_MSG,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("memoises per chain (single fetch across two calls)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ addresses: { ethereum: TURBO_WALLET } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    await getTurboPaymentWallet({ chainId: mainnet.id });
    await getTurboPaymentWallet({ chainId: mainnet.id });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does NOT cache failures (next call retries)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ addresses: { ethereum: TURBO_WALLET } }) });
    vi.stubGlobal("fetch", fetchMock);
    await expect(getTurboPaymentWallet({ chainId: mainnet.id })).rejects.toThrow(/HTTP 503/);
    const out = await getTurboPaymentWallet({ chainId: mainnet.id });
    expect(out.ethereum).toBe(TURBO_WALLET.toLowerCase());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects a malformed /info response", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ addresses: { ethereum: "not-an-address" } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(getTurboPaymentWallet({ chainId: mainnet.id })).rejects.toThrow(/missing addresses\.ethereum/);
  });

  it("throws synchronously on chains without Turbo", async () => {
    await expect(getTurboPaymentWallet({ chainId: localhost.id })).rejects.toThrow(/Turbo not enabled/);
  });
});

describe("uploadPublicFileFree (ephemeral-key free upload)", () => {
  it("uploads the file and returns the SDK's data-item id", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    const file = new File(["# hello"], "note.md", { type: "text/markdown" });

    const out = await uploadPublicFileFree({ file, contentType: "text/markdown" });

    expect(out).toEqual({
      id: "free-upload-id",
      dataCaches: ["https://turbo-gateway.com"],
      fastFinalityIndexes: ["https://arweave.net"],
    });
    expect(mocks.uploadFile).toHaveBeenCalledTimes(1);
    const arg = mocks.uploadFile.mock.calls[0][0];
    expect(arg.file).toBe(file);
    expect(arg.dataItemOpts).toEqual({ tags: [{ name: "Content-Type", value: "text/markdown" }] });
  });

  it("omits the Content-Type tag when no contentType is given", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    const file = new File(["x"], "note.md");

    await uploadPublicFileFree({ file });

    expect(mocks.uploadFile.mock.calls[0][0].dataItemOpts).toBeUndefined();
  });

  it("signs with a fresh ephemeral key each call (not the burner cache)", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    const file = new File(["x"], "note.md");

    await uploadPublicFileFree({ file });
    await uploadPublicFileFree({ file });

    // Unlike the burner-paid path (which memoises one client per
    // burner+chain), each free upload mints a throwaway key, so the SDK is
    // re-authenticated every time.
    expect(mocks.authenticated).toHaveBeenCalledTimes(2);
    const keys = mocks.authenticated.mock.calls.map((c) => c[0].privateKey);
    expect(keys[0]).not.toBe(keys[1]);
    expect(mocks.authenticated.mock.calls[0][0].token).toBe("ethereum");
  });

  it("rejects an over-limit file without touching the SDK", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);
    const file = new File([new Uint8Array(FREE_UPLOAD_MAX_BYTES + 1)], "big.md");

    await expect(uploadPublicFileFree({ file })).rejects.toThrow(/free tier/);
    expect(mocks.authenticated).not.toHaveBeenCalled();
    expect(mocks.uploadFile).not.toHaveBeenCalled();
  });
});
