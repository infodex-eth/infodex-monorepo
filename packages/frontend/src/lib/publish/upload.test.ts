// Tests for the M14 upload phase + resume.
//
// `turbo.ts` is mocked at module scope so the four upload entry points
// (`getBalance`, `uploadDataItem`, `submitFundTransaction`, `wincToWei`,
// `getTurboPaymentWallet`) can be driven from per-test return values without
// hitting Turbo's hosted service. `pending-uploads.ts` runs for real against
// `fake-indexeddb` (same pattern as the M10 + M11 tests).

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Address, Hex, PublicClient } from "viem";

// happy-dom's `Blob` is not structured-cloneable by Node's `structuredClone`
// (fake-indexeddb uses it). Swap in the Node Blob only for the test process.
// New-shape rows store `Uint8Array` and don't need this; the legacy-Blob-row
// regression tests below still round-trip Blobs through fake-indexeddb.
globalThis.Blob = NodeBlob as unknown as typeof globalThis.Blob;

// Hoisted mocks for turbo — see vi.mock factory below.
vi.mock("./turbo", () => ({
  getBalance: vi.fn(),
  getTurboPaymentWallet: vi.fn(),
  submitFundTransaction: vi.fn(),
  uploadDataItem: vi.fn(),
  wincToWei: vi.fn(),
  buildTopUpTx: vi.fn(),
}));

import * as turbo from "./turbo";
import {
  _resetStoreForTesting,
  put as putPendingUpload,
  getById as getPendingUploadById,
  type PendingUpload,
} from "./pending-uploads";
import {
  _resetIntervalsForTesting,
  _setIntervalsForTesting,
  PUBLISHED_LISTINGS_LINK_PHRASE,
  runUploads,
  resumeUpload,
} from "./upload";
import { deriveBurner, type Burner } from "@/lib/burner";

// Pinned 32-byte master for a stable burner identity.
const MASTER = new Uint8Array(32);
for (let i = 0; i < 32; i++) MASTER[i] = (i + 0x11) & 0xff;

const WALLET: Address = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PROXY: Address = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TURBO_HOSTED: Address = "0xcccccccccccccccccccccccccccccccccccccccc";
const MANIFEST_ID = `0x${"ab".repeat(32)}` as Hex;
const IV_HEX = `0x${"cd".repeat(12)}` as Hex;
const CHAIN_ID = 11155111;

function makeRow(overrides: Partial<PendingUpload> = {}): PendingUpload {
  return {
    id: MANIFEST_ID,
    walletAddr: WALLET,
    chainId: CHAIN_ID,
    burnerAddr: "0x0000000000000000000000000000000000000000",
    proxyAddr: PROXY,
    manifestId: MANIFEST_ID,
    ivHex: IV_HEX,
    dataItems: {
      // Distinct byte counts pin item order without leaking content.
      publicMd: new Uint8Array(11),
      privateEnc: new Uint8Array(22),
      metaEvidence: new Uint8Array(33),
      manifest: new Uint8Array(44),
    },
    formArgs: {
      topUp: {
        to: TURBO_HOSTED,
        value: 100_000_000n,
        // Buffer = ceil(cost * 1.1). The credit wait exits on `costWinc`; funding
        // targets the larger `expectedBalanceWinc`.
        expectedBalanceWinc: 1_100_000n,
        costWinc: 1_000_000n,
        data: "0x6d656d6f" as Hex,
      },
      turboTopUpWei: 100_000_000n,
      topUpTxId: "0xdeadbeef" as Hex,
      topUpSignedTxBytes: "0x02f8a0" as Hex,
    },
    status: "committed",
    createdAt: 1_735_680_000_000,
    ...overrides,
  };
}

function makePublicClient(overrides: Partial<PublicClient> = {}): PublicClient {
  return {
    estimateFeesPerGas: vi.fn().mockResolvedValue({
      maxFeePerGas: 100n,
      maxPriorityFeePerGas: 50n,
    }),
    getTransactionCount: vi.fn().mockResolvedValue(7),
    sendRawTransaction: vi.fn().mockResolvedValue("0xnewtxhash"),
    getTransaction: vi.fn().mockResolvedValue({ hash: "0xdeadbeef" }),
    ...overrides,
  } as unknown as PublicClient;
}

let burner: Burner;

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  _resetStoreForTesting();
  vi.clearAllMocks();
  _setIntervalsForTesting({ pollMs: 1, nudgeMs: 60_000 });
  burner = await deriveBurner(MASTER);
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetIntervalsForTesting();
});

describe("runUploads", () => {
  it("uploads four items in spec order and deletes the row on success", async () => {
    vi.mocked(turbo.uploadDataItem).mockImplementation(async ({ signedBytes }) => ({
      id: `id-${signedBytes.byteLength}`,
      winc: "100",
      dataCaches: [],
      fastFinalityIndexes: [],
    }));

    const row = makeRow({ burnerAddr: burner.address });
    await putPendingUpload(row);

    const result = await runUploads({ id: row.id }, { burner, chainId: CHAIN_ID });

    const calls = vi.mocked(turbo.uploadDataItem).mock.calls;
    expect(calls.map((c) => c[0].signedBytes.byteLength)).toEqual([11, 22, 33, 44]);
    expect(result).toEqual({
      publicMdId: "id-11",
      privateEncId: "id-22",
      metaEvidenceId: "id-33",
      manifestId: "id-44",
    });
    expect(await getPendingUploadById(row.id)).toBeUndefined();
  });

  it("flips status to 'uploading' and leaves it there on mid-stream failure", async () => {
    vi.mocked(turbo.uploadDataItem)
      .mockResolvedValueOnce({ id: "id-1", winc: "10", dataCaches: [], fastFinalityIndexes: [] })
      .mockResolvedValueOnce({ id: "id-2", winc: "10", dataCaches: [], fastFinalityIndexes: [] })
      .mockRejectedValueOnce(new Error("turbo 500"));

    const row = makeRow({ burnerAddr: burner.address });
    await putPendingUpload(row);

    await expect(runUploads({ id: row.id }, { burner, chainId: CHAIN_ID })).rejects.toThrow(
      /turbo 500/,
    );

    const still = await getPendingUploadById(row.id);
    expect(still?.status).toBe("uploading");
  });

  it("emits an UploadPhase per item in order", async () => {
    vi.mocked(turbo.uploadDataItem).mockResolvedValue({ id: "x", winc: "0", dataCaches: [], fastFinalityIndexes: [] });
    const row = makeRow({ burnerAddr: burner.address });
    await putPendingUpload(row);

    const phases: number[] = [];
    await runUploads(
      { id: row.id },
      {
        burner,
        chainId: CHAIN_ID,
        onPhase: (p) => {
          if (p.kind === "uploading") phases.push(p.which);
        },
      },
    );
    expect(phases).toEqual([1, 2, 3, 4]);
  });

  // Rows persisted before the WebKit fix stored the data items as `Blob`s
  // (see `SignedDataItemRefs`) — the read path must keep accepting them.
  function makeLegacyBlobItems(): PendingUpload["dataItems"] {
    return {
      publicMd: new Blob([new Uint8Array(11)]),
      privateEnc: new Blob([new Uint8Array(22)]),
      metaEvidence: new Blob([new Uint8Array(33)]),
      manifest: new Blob([new Uint8Array(44)]),
    } as unknown as PendingUpload["dataItems"];
  }

  it("still uploads a legacy row whose dataItems are Blobs", async () => {
    vi.mocked(turbo.uploadDataItem).mockImplementation(async ({ signedBytes }) => ({
      id: `id-${signedBytes.byteLength}`,
      winc: "100",
      dataCaches: [],
      fastFinalityIndexes: [],
    }));

    const row = makeRow({ burnerAddr: burner.address, dataItems: makeLegacyBlobItems() });
    await putPendingUpload(row);

    const result = await runUploads({ id: row.id }, { burner, chainId: CHAIN_ID });

    const calls = vi.mocked(turbo.uploadDataItem).mock.calls;
    expect(calls.map((c) => c[0].signedBytes.byteLength)).toEqual([11, 22, 33, 44]);
    expect(result.manifestId).toBe("id-44");
    expect(await getPendingUploadById(row.id)).toBeUndefined();
  });

  it("maps a purged legacy Blob (WebKit NotFoundError) to the recover guidance", async () => {
    const row = makeRow({ burnerAddr: burner.address, dataItems: makeLegacyBlobItems() });
    await putPendingUpload(row);

    // WebKit's exact DOMException shape when the IDB blob backing file is gone.
    vi.spyOn(NodeBlob.prototype, "arrayBuffer").mockRejectedValue(
      Object.assign(new Error("The object can not be found here."), { name: "NotFoundError" }),
    );

    // The message must carry the exact phrase `ErrorText` linkifies to
    // /account/published — see PUBLISHED_LISTINGS_LINK_PHRASE.
    await expect(runUploads({ id: row.id }, { burner, chainId: CHAIN_ID })).rejects.toThrow(
      new RegExp(
        String.raw`purged this listing's saved upload data \(item 1/4\)\. Open ${PUBLISHED_LISTINGS_LINK_PHRASE} and .*Finish upload`,
      ),
    );
    expect(vi.mocked(turbo.uploadDataItem)).not.toHaveBeenCalled();
    // The row survives for the banner / "Finish upload" recover flow.
    expect(await getPendingUploadById(row.id)).toBeDefined();
  });

  it("maps NotFoundError by name even when the message differs", async () => {
    const row = makeRow({ burnerAddr: burner.address, dataItems: makeLegacyBlobItems() });
    await putPendingUpload(row);

    vi.spyOn(NodeBlob.prototype, "arrayBuffer").mockRejectedValue(
      Object.assign(new Error("backing store gone"), { name: "NotFoundError" }),
    );

    await expect(runUploads({ id: row.id }, { burner, chainId: CHAIN_ID })).rejects.toThrow(
      /purged this listing's saved upload data/,
    );
  });

  it("passes unrelated legacy-Blob read failures through unchanged", async () => {
    const row = makeRow({ burnerAddr: burner.address, dataItems: makeLegacyBlobItems() });
    await putPendingUpload(row);

    vi.spyOn(NodeBlob.prototype, "arrayBuffer").mockRejectedValue(new Error("boom"));

    await expect(runUploads({ id: row.id }, { burner, chainId: CHAIN_ID })).rejects.toThrow(
      /boom/,
    );
  });
});

describe("resumeUpload", () => {
  it("short-circuits to uploads when balance is already at target", async () => {
    vi.mocked(turbo.getBalance).mockResolvedValue({ winc: 5_000_000n });
    vi.mocked(turbo.uploadDataItem).mockResolvedValue({ id: "x", winc: "0", dataCaches: [], fastFinalityIndexes: [] });

    const row = makeRow({ burnerAddr: burner.address });
    await putPendingUpload(row);

    await resumeUpload(
      { id: row.id },
      { burner, chainId: CHAIN_ID, publicClient: makePublicClient() },
    );

    expect(vi.mocked(turbo.submitFundTransaction)).not.toHaveBeenCalled();
    expect(vi.mocked(turbo.uploadDataItem)).toHaveBeenCalledTimes(4);
    expect(await getPendingUploadById(row.id)).toBeUndefined();
  });

  it("free-tier rows (costWinc 0n) upload without ever touching the Payment Service", async () => {
    // Payment Service fully down (payment.ardrive.dev DNS outage, 2026-07) —
    // every balance read would throw. A row whose items all fit the free tier
    // must resume straight to the uploads without a single Payment-Service call.
    vi.mocked(turbo.getBalance).mockRejectedValue(new TypeError("Load failed"));
    vi.mocked(turbo.uploadDataItem).mockResolvedValue({ id: "x", winc: "0", dataCaches: [], fastFinalityIndexes: [] });

    const row = makeRow({
      burnerAddr: burner.address,
      formArgs: {
        topUp: {
          to: "0x0000000000000000000000000000000000000000" as Address,
          value: 0n,
          data: "0x" as Hex,
          expectedBalanceWinc: 0n,
          costWinc: 0n,
        },
        turboTopUpWei: 0n,
      },
    });
    await putPendingUpload(row);

    await resumeUpload(
      { id: row.id },
      { burner, chainId: CHAIN_ID, publicClient: makePublicClient() },
    );

    expect(vi.mocked(turbo.getBalance)).not.toHaveBeenCalled();
    expect(vi.mocked(turbo.getTurboPaymentWallet)).not.toHaveBeenCalled();
    expect(vi.mocked(turbo.submitFundTransaction)).not.toHaveBeenCalled();
    expect(vi.mocked(turbo.uploadDataItem)).toHaveBeenCalledTimes(4);
    expect(await getPendingUploadById(row.id)).toBeUndefined();
  });

  it("nudges submitFundTransaction and proceeds once balance lands", async () => {
    vi.mocked(turbo.getBalance)
      .mockResolvedValueOnce({ winc: 0n })
      .mockResolvedValueOnce({ winc: 5_000_000n });
    vi.mocked(turbo.submitFundTransaction).mockResolvedValue();
    vi.mocked(turbo.uploadDataItem).mockResolvedValue({ id: "x", winc: "0", dataCaches: [], fastFinalityIndexes: [] });

    const row = makeRow({ burnerAddr: burner.address });
    await putPendingUpload(row);

    await resumeUpload(
      { id: row.id },
      { burner, chainId: CHAIN_ID, publicClient: makePublicClient() },
    );

    expect(vi.mocked(turbo.submitFundTransaction)).toHaveBeenCalledWith(
      expect.objectContaining({ txId: "0xdeadbeef" }),
    );
    expect(vi.mocked(turbo.uploadDataItem)).toHaveBeenCalledTimes(4);
  });

  it("rebroadcasts signed bytes when getTransaction reports the tx is gone", async () => {
    vi.mocked(turbo.getBalance)
      .mockResolvedValueOnce({ winc: 0n })
      .mockResolvedValueOnce({ winc: 5_000_000n });
    vi.mocked(turbo.submitFundTransaction).mockResolvedValue();
    vi.mocked(turbo.uploadDataItem).mockResolvedValue({ id: "x", winc: "0", dataCaches: [], fastFinalityIndexes: [] });

    const sendRaw = vi.fn().mockResolvedValue("0xrebroadcast");
    const pubClient = makePublicClient({
      getTransaction: vi.fn().mockRejectedValue(new Error("not found")),
      sendRawTransaction: sendRaw,
    } as Partial<PublicClient>);

    const row = makeRow({ burnerAddr: burner.address });
    await putPendingUpload(row);

    await resumeUpload(
      { id: row.id },
      { burner, chainId: CHAIN_ID, publicClient: pubClient },
    );

    expect(sendRaw).toHaveBeenCalledWith({ serializedTransaction: "0x02f8a0" });
  });

  it("builds + signs + broadcasts a fresh top-up tx when topUpTxId is absent", async () => {
    vi.mocked(turbo.getBalance)
      .mockResolvedValueOnce({ winc: 0n })
      .mockResolvedValueOnce({ winc: 5_000_000n });
    vi.mocked(turbo.wincToWei).mockResolvedValue(42_000_000_000n);
    vi.mocked(turbo.getTurboPaymentWallet).mockResolvedValue({ ethereum: TURBO_HOSTED });
    vi.mocked(turbo.buildTopUpTx).mockReturnValue({
      to: TURBO_HOSTED,
      value: 42_000_000_000n,
      data: "0x6d656d6f" as Hex,
    });
    // Force the eventual upload to fail so the row sticks around and we can
    // observe the patched formArgs.
    vi.mocked(turbo.uploadDataItem).mockRejectedValue(new Error("turbo 500"));

    const sendRaw = vi.fn().mockResolvedValue("0xfreshtopup");
    const pubClient = makePublicClient({ sendRawTransaction: sendRaw } as Partial<PublicClient>);

    const row = makeRow({
      burnerAddr: burner.address,
      formArgs: {
        topUp: {
          to: TURBO_HOSTED,
          value: 0n,
          data: "0x6d656d6f" as Hex,
          expectedBalanceWinc: 1_000_000n,
        },
        turboTopUpWei: 0n,
        // No topUpTxId / topUpSignedTxBytes — preflight skipped the top-up.
      },
    });
    await putPendingUpload(row);

    await expect(
      resumeUpload({ id: row.id }, { burner, chainId: CHAIN_ID, publicClient: pubClient }),
    ).rejects.toThrow();

    expect(vi.mocked(turbo.wincToWei)).toHaveBeenCalled();
    expect(vi.mocked(turbo.buildTopUpTx)).toHaveBeenCalledWith(
      expect.objectContaining({ amountWei: 42_000_000_000n, destinationAddress: burner.address }),
    );
    expect(sendRaw).toHaveBeenCalled();

    // Row was patched with the new ids before the upload attempt failed.
    const refreshed = await getPendingUploadById(row.id);
    const fa = refreshed?.formArgs as Record<string, unknown>;
    expect(fa?.topUpTxId).toBe("0xfreshtopup");
  });

  it("rejects rows still at status='preflight'", async () => {
    const row = makeRow({ burnerAddr: burner.address, status: "preflight" });
    await putPendingUpload(row);

    await expect(
      resumeUpload(
        { id: row.id },
        { burner, chainId: CHAIN_ID, publicClient: makePublicClient() },
      ),
    ).rejects.toThrow(/preflight/);
  });

  it("skips the fund/poll block when balance is ≥ costWinc but BELOW the buffer (off-by-one fix)", async () => {
    // The hard-lock regression: a credited balance lands between costWinc
    // (1_000_000) and the buffered expectedBalanceWinc (1_100_000). The old
    // code gated on the buffer and hung here; now it proceeds straight to
    // uploads with no funding/poll at all.
    vi.mocked(turbo.getBalance).mockResolvedValue({ winc: 1_050_000n });
    vi.mocked(turbo.uploadDataItem).mockResolvedValue({
      id: "x",
      winc: "0",
      dataCaches: [],
      fastFinalityIndexes: [],
    });

    const row = makeRow({ burnerAddr: burner.address });
    await putPendingUpload(row);

    await resumeUpload(
      { id: row.id },
      { burner, chainId: CHAIN_ID, publicClient: makePublicClient() },
    );

    expect(vi.mocked(turbo.submitFundTransaction)).not.toHaveBeenCalled();
    expect(vi.mocked(turbo.uploadDataItem)).toHaveBeenCalledTimes(4);
    expect(await getPendingUploadById(row.id)).toBeUndefined();
  });

  it("the credit poll exits as soon as balance reaches costWinc (below the buffer)", async () => {
    // Enter the fund/poll block (first read below cost), then land between
    // costWinc and the buffer → must exit and upload (old code looped forever).
    vi.mocked(turbo.getBalance)
      .mockResolvedValueOnce({ winc: 0n })
      .mockResolvedValueOnce({ winc: 1_050_000n });
    vi.mocked(turbo.submitFundTransaction).mockResolvedValue();
    vi.mocked(turbo.uploadDataItem).mockResolvedValue({
      id: "x",
      winc: "0",
      dataCaches: [],
      fastFinalityIndexes: [],
    });

    const row = makeRow({ burnerAddr: burner.address });
    await putPendingUpload(row);

    await resumeUpload(
      { id: row.id },
      { burner, chainId: CHAIN_ID, publicClient: makePublicClient() },
    );

    expect(vi.mocked(turbo.uploadDataItem)).toHaveBeenCalledTimes(4);
    expect(await getPendingUploadById(row.id)).toBeUndefined();
  });

  it("back-fills costWinc from expectedBalanceWinc for legacy rows (no costWinc persisted)", async () => {
    // Legacy row: topUp has expectedBalanceWinc but NO costWinc. readFormArgs
    // back-fills cost = expectedBalanceWinc*10/11 (= 1_000_000). A balance at
    // exactly that floor (below the 1_100_000 buffer) still proceeds.
    vi.mocked(turbo.getBalance).mockResolvedValue({ winc: 1_000_000n });
    vi.mocked(turbo.uploadDataItem).mockResolvedValue({
      id: "x",
      winc: "0",
      dataCaches: [],
      fastFinalityIndexes: [],
    });

    const row = makeRow({
      burnerAddr: burner.address,
      formArgs: {
        topUp: {
          to: TURBO_HOSTED,
          value: 100_000_000n,
          data: "0x6d656d6f" as Hex,
          expectedBalanceWinc: 1_100_000n,
          // No costWinc — simulates a row persisted before the field existed.
        },
        turboTopUpWei: 100_000_000n,
        topUpTxId: "0xdeadbeef" as Hex,
        topUpSignedTxBytes: "0x02f8a0" as Hex,
      },
    });
    await putPendingUpload(row);

    await resumeUpload(
      { id: row.id },
      { burner, chainId: CHAIN_ID, publicClient: makePublicClient() },
    );

    expect(vi.mocked(turbo.submitFundTransaction)).not.toHaveBeenCalled();
    expect(vi.mocked(turbo.uploadDataItem)).toHaveBeenCalledTimes(4);
    expect(await getPendingUploadById(row.id)).toBeUndefined();
  });
});
