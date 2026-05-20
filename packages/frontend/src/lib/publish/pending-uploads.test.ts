import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { Blob as NodeBlob } from "node:buffer";
import { beforeEach, describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";

// happy-dom's `Blob` is not structured-cloneable through Node's
// `structuredClone` (which fake-indexeddb uses internally) — the clone
// degrades to a plain `Object` and the bytes are lost. Node's native Blob
// round-trips correctly. We swap the global only here, so production
// code that runs in a real browser is unaffected.
globalThis.Blob = NodeBlob as unknown as typeof globalThis.Blob;

import {
  _resetStoreForTesting,
  deletePending,
  getByWalletChain,
  markStatus,
  put,
  type PendingUpload,
} from "./pending-uploads";

const WALLET_A: Address = "0x1111111111111111111111111111111111111111";
const WALLET_B: Address = "0x2222222222222222222222222222222222222222";
const BURNER: Address = "0x3333333333333333333333333333333333333333";
const PROXY: Address = "0x4444444444444444444444444444444444444444";
const MANIFEST_ID = `0x${"ab".repeat(32)}` as Hex;
const IV_HEX = `0x${"cd".repeat(12)}` as Hex;

function makeEntry(overrides: Partial<PendingUpload> = {}): PendingUpload {
  return {
    id: "abc",
    walletAddr: WALLET_A,
    chainId: 11155111,
    burnerAddr: BURNER,
    proxyAddr: PROXY,
    manifestId: MANIFEST_ID,
    ivHex: IV_HEX,
    dataItems: {
      publicMd: new Blob([new Uint8Array([1, 2, 3])]),
      privateEnc: new Blob([new Uint8Array([4, 5, 6])]),
      metaEvidence: new Blob([new Uint8Array([7, 8, 9])]),
      manifest: new Blob([new Uint8Array([10, 11, 12])]),
    },
    formArgs: { title: "Hello" },
    status: "preflight",
    createdAt: 1_735_680_000_000,
    ...overrides,
  };
}

beforeEach(() => {
  // Fresh IDB per test + drop the module's cached store handle so the next
  // `createStore` call reopens against the new factory.
  globalThis.indexedDB = new IDBFactory();
  _resetStoreForTesting();
});

describe("pending-uploads", () => {
  it("put + getByWalletChain round-trips a single entry", async () => {
    await put(makeEntry());

    const rows = await getByWalletChain({
      walletAddr: WALLET_A,
      chainId: 11155111,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe("abc");
    expect(rows[0].manifestId).toBe(MANIFEST_ID);
    expect(rows[0].ivHex).toBe(IV_HEX);
    expect(rows[0].formArgs).toEqual({ title: "Hello" });
    expect(rows[0].status).toBe("preflight");

    const publicMd = new Uint8Array(
      await rows[0].dataItems.publicMd.arrayBuffer(),
    );
    expect(Array.from(publicMd)).toEqual([1, 2, 3]);
    const manifest = new Uint8Array(
      await rows[0].dataItems.manifest.arrayBuffer(),
    );
    expect(Array.from(manifest)).toEqual([10, 11, 12]);
  });

  it("getByWalletChain filters across multiple {wallet, chain} pairs", async () => {
    await put(
      makeEntry({ id: "a-sepolia", walletAddr: WALLET_A, chainId: 11155111 }),
    );
    await put(makeEntry({ id: "a-mainnet", walletAddr: WALLET_A, chainId: 1 }));
    await put(
      makeEntry({ id: "b-sepolia", walletAddr: WALLET_B, chainId: 11155111 }),
    );

    const aSepolia = await getByWalletChain({
      walletAddr: WALLET_A,
      chainId: 11155111,
    });
    expect(aSepolia.map((r) => r.id)).toEqual(["a-sepolia"]);

    const aMainnet = await getByWalletChain({
      walletAddr: WALLET_A,
      chainId: 1,
    });
    expect(aMainnet.map((r) => r.id)).toEqual(["a-mainnet"]);

    const bSepolia = await getByWalletChain({
      walletAddr: WALLET_B,
      chainId: 11155111,
    });
    expect(bSepolia.map((r) => r.id)).toEqual(["b-sepolia"]);
  });

  it("getByWalletChain is case-insensitive on the wallet address", async () => {
    await put(
      makeEntry({
        walletAddr:
          "0xABCD1234abcd1234ABCD1234abcd1234ABCD1234" as Address,
      }),
    );

    const rows = await getByWalletChain({
      walletAddr:
        "0xabcd1234ABCD1234abcd1234ABCD1234ABCD1234" as Address,
      chainId: 11155111,
    });
    expect(rows).toHaveLength(1);
  });

  it("getByWalletChain returns [] when nothing matches", async () => {
    await put(makeEntry({ id: "a", walletAddr: WALLET_A }));

    expect(
      await getByWalletChain({ walletAddr: WALLET_B, chainId: 11155111 }),
    ).toEqual([]);
    expect(
      await getByWalletChain({ walletAddr: WALLET_A, chainId: 1 }),
    ).toEqual([]);
  });

  it("deletePending removes only the targeted row", async () => {
    await put(makeEntry({ id: "keep" }));
    await put(makeEntry({ id: "drop" }));

    await deletePending("drop");

    const rows = await getByWalletChain({
      walletAddr: WALLET_A,
      chainId: 11155111,
    });
    expect(rows.map((r) => r.id)).toEqual(["keep"]);
  });

  it("deletePending on a missing id is a no-op", async () => {
    await put(makeEntry({ id: "keep" }));

    await expect(deletePending("missing")).resolves.toBeUndefined();

    const rows = await getByWalletChain({
      walletAddr: WALLET_A,
      chainId: 11155111,
    });
    expect(rows.map((r) => r.id)).toEqual(["keep"]);
  });

  it("markStatus updates status and preserves every other field", async () => {
    await put(makeEntry({ id: "abc", status: "preflight" }));

    await markStatus("abc", "committed");

    const [row] = await getByWalletChain({
      walletAddr: WALLET_A,
      chainId: 11155111,
    });
    expect(row.status).toBe("committed");
    expect(row.id).toBe("abc");
    expect(row.manifestId).toBe(MANIFEST_ID);
    expect(row.formArgs).toEqual({ title: "Hello" });
  });

  it("markStatus throws when the row does not exist", async () => {
    await expect(markStatus("nope", "committed")).rejects.toThrow(
      /no row with id/,
    );
  });

  it("put on an existing id upserts", async () => {
    await put(makeEntry({ id: "abc", formArgs: { title: "v1" } }));
    await put(makeEntry({ id: "abc", formArgs: { title: "v2" } }));

    const rows = await getByWalletChain({
      walletAddr: WALLET_A,
      chainId: 11155111,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].formArgs).toEqual({ title: "v2" });
  });

  // Simulated reload: write a row, drop the cached `UseStore` handle so the
  // next read reopens the IDB connection from scratch, then verify the data
  // is still there. The IDBFactory is NOT reset between write and read, so
  // this exercises persistence across a JS-side cache flush only — which is
  // what a real tab reload looks like to this module.
  it("survives a simulated tab reload", async () => {
    await put(makeEntry({ id: "persisted", formArgs: { title: "before" } }));

    _resetStoreForTesting();

    const rows = await getByWalletChain({
      walletAddr: WALLET_A,
      chainId: 11155111,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe("persisted");
    expect(rows[0].formArgs).toEqual({ title: "before" });

    const bytes = new Uint8Array(
      await rows[0].dataItems.privateEnc.arrayBuffer(),
    );
    expect(Array.from(bytes)).toEqual([4, 5, 6]);
  });
});
