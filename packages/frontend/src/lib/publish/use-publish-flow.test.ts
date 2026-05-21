// Integration test for the M11 pre-flight orchestrator.
//
// Asserts the spec's acceptance criterion: the whole pipeline runs without
// any wallet prompt and produces deterministic output for fixed inputs.
// All randomness is pinned via a `crypto.getRandomValues` spy (AES key /
// IV) and the FHE / Turbo SDK boundaries are mocked through the existing
// `_set*LoaderForTesting` seams. The arbundles signer runs for real —
// RFC-6979 on a pinned burner key produces byte-identical signatures
// across runs, so the resulting `manifestId` is reproducible.

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stringToHex, type Address, type Hex } from "viem";
import { sepolia } from "viem/chains";

import { deriveBurner } from "@/lib/burner";

// happy-dom's `Blob` is not structured-cloneable by Node's `structuredClone`
// (fake-indexeddb uses it). Node's native Blob round-trips correctly.
globalThis.Blob = NodeBlob as unknown as typeof globalThis.Blob;

import { _resetFhevmInstanceForTesting, _setSdkLoaderForTesting as setFheLoader } from "./fhe";
import { _resetTurboCachesForTesting, _setSdkLoaderForTesting as setTurboLoader } from "./turbo";
import { _resetStoreForTesting } from "./pending-uploads";
import {
  runPreflight,
  type PublishFormInputs,
  type PreflightDeps,
  type RegistryStateReader,
} from "./use-publish-flow";

// Pinned 32-byte burner private key — deterministic burner address +
// deterministic ANS-104 signatures. Same key across both deterministic
// re-runs of the orchestrator.
const BURNER_PRIVATE_KEY = new Uint8Array(32);
for (let i = 0; i < 32; i++) BURNER_PRIVATE_KEY[i] = i + 1; // 0x010203...20

const WALLET_ADDR: Address = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TURBO_HOSTED: Address = "0x9999999999999999999999999999999999999999";
const ZERO_ADDR: Address = "0x0000000000000000000000000000000000000000";

function makeForm(): PublishFormInputs {
  return {
    title: "Test listing",
    description: "A test listing description",
    priceCentsUSD: 1999n,
    copies: 0,
    releaseStrategy: 1,
    numCopies: 0n,
    publicMd: new TextEncoder().encode("# Hello\n\nPublic markdown body."),
    privateFile: new TextEncoder().encode("private bytes — keep secret"),
    extraStakeWei: 12345n,
  };
}

/** Mocks all of `crypto.getRandomValues` with a deterministic byte pattern
 *  so AES key + IV come out identical across runs. */
function pinRandom() {
  let counter = 0;
  vi.spyOn(crypto, "getRandomValues").mockImplementation(
    <T extends ArrayBufferView | null>(arr: T): T => {
      if (!arr) return arr;
      const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
      for (let i = 0; i < view.length; i++) {
        view[i] = (counter + i) & 0xff;
      }
      counter += view.length;
      return arr;
    }
  );
}

function pinFhe() {
  setFheLoader(
    async () =>
      ({
        initSDK: async () => undefined,
        createInstance: async () => ({
          createEncryptedInput: () => ({
            add128: () => ({
              encrypt: async () => ({
                handles: [new Uint8Array(32).fill(0xab)],
                inputProof: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
              }),
            }),
          }),
        }),
        SepoliaConfig: { chainId: sepolia.id },
      }) as unknown as typeof import("@zama-fhe/relayer-sdk/web")
  );
}

function pinTurbo({
  costWincPerByte = 100n,
  balanceWinc = "0",
}: { costWincPerByte?: bigint; balanceWinc?: string } = {}) {
  setTurboLoader(
    async () =>
      ({
        TurboFactory: {
          authenticated: () => ({
            getUploadCosts: async ({ bytes }: { bytes: number[] }) =>
              bytes.map((b) => ({ winc: String(BigInt(b) * costWincPerByte) })),
            getBalance: async () => ({ winc: balanceWinc }),
            // 1 ETH (1e18 wei) → 1e18 winc → rate of 10×: 0.1 ETH → 1e18 winc.
            getWincForToken: async () => ({
              winc: "1000000000000000000",
              actualTokenAmount: "100000000000000000",
            }),
            submitFundTransaction: async () => ({ id: "tx-0xmock", status: "pending" }),
            uploadSignedDataItem: async () => ({ id: "data-item-id", winc: "42" }),
          }),
        },
      }) as unknown as typeof import("@ardrive/turbo-sdk")
  );
}

function pinFetch(walletAddr: Address) {
  vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    json: async () => ({ addresses: { ethereum: walletAddr } }),
  } as Response);
}

function makeRegistry(
  overrides: Partial<
    Record<keyof RegistryStateReader, RegistryStateReader[keyof RegistryStateReader]>
  > = {}
): RegistryStateReader {
  return {
    burnerOwner: async () => ZERO_ADDR,
    proxyCodeSize: async () => 0n,
    ...overrides,
  } as RegistryStateReader;
}

function makeDeps(overrides: Partial<PreflightDeps> = {}): PreflightDeps {
  const burner = deriveBurner(BURNER_PRIVATE_KEY);
  return {
    burner,
    walletAddr: WALLET_ADDR,
    chainId: sepolia.id,
    fheNetwork: "https://rpc.mock.local",
    registry: makeRegistry(),
    ...overrides,
  };
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  _resetStoreForTesting();
  _resetFhevmInstanceForTesting();
  _resetTurboCachesForTesting();
  pinRandom();
  pinFhe();
  pinTurbo();
  pinFetch(TURBO_HOSTED);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runPreflight", () => {
  it("produces an output that matches the spec field list (no wallet prompts)", async () => {
    const deps = makeDeps();
    const out = await runPreflight(makeForm(), deps);

    // Spec output: { dataItems, manifestId, formArgs, chainId, walletAddr,
    // burnerAddr, proxyAddr, ivHex, turboTopUpWei, isFirstListing, registerSig }
    expect(out.dataItems).toBeDefined();
    expect(out.dataItems.publicMd.signedBytes.byteLength).toBeGreaterThan(0);
    expect(out.dataItems.privateEnc.signedBytes.byteLength).toBeGreaterThan(0);
    expect(out.dataItems.metaEvidence.signedBytes.byteLength).toBeGreaterThan(0);
    expect(out.dataItems.manifest.signedBytes.byteLength).toBeGreaterThan(0);
    expect(out.manifestId).toBe(out.dataItems.manifestId);
    expect(out.manifestId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(out.chainId).toBe(sepolia.id);
    expect(out.walletAddr).toBe(WALLET_ADDR);
    expect(out.burnerAddr).toBe(deps.burner.address);
    expect(out.proxyAddr).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(out.ivHex).toMatch(/^0x[0-9a-f]{24}$/);
    expect(typeof out.turboTopUpWei).toBe("bigint");
    expect(out.isFirstListing).toBe(true);
    expect(out.registerSig).toMatch(/^0x[0-9a-f]{130}$/);
  });

  it("threads predictProxyAddress into createListing's FHE inputs", async () => {
    const out = await runPreflight(makeForm(), makeDeps());
    expect(out.formArgs.inputKeyCt).toBe(`0x${"ab".repeat(32)}`);
    expect(out.formArgs.inputProof).toBe("0xdeadbeef");
    expect(out.formArgs.iv).toBe(out.ivHex);
    expect(out.formArgs.manifestId).toBe(out.manifestId);
    expect(out.formArgs.title).toBe(stringToHex("Test listing", { size: 32 }));
    expect(out.formArgs.metaEvidenceURI).toBe(`https://arweave.net/${out.dataItems.manifest.id}`);
  });

  it("is byte-deterministic for fixed inputs (two clean runs collide)", async () => {
    const first = await runPreflight(makeForm(), makeDeps());

    // Reset randomness + IDB + SDK caches; re-run.
    vi.restoreAllMocks();
    globalThis.indexedDB = new IDBFactory();
    _resetStoreForTesting();
    _resetFhevmInstanceForTesting();
    _resetTurboCachesForTesting();
    pinRandom();
    pinFhe();
    pinTurbo();
    pinFetch(TURBO_HOSTED);
    const second = await runPreflight(makeForm(), makeDeps());

    expect(second.manifestId).toBe(first.manifestId);
    expect(second.ivHex).toBe(first.ivHex);
    expect(second.formArgs).toEqual(first.formArgs);
    expect(second.registerSig).toBe(first.registerSig);
    expect(second.burnerAddr).toBe(first.burnerAddr);
    expect(second.proxyAddr).toBe(first.proxyAddr);
    expect(second.turboTopUpWei).toBe(first.turboTopUpWei);
    expect(second.topUp.data).toBe(first.topUp.data);
    expect(second.topUp.value).toBe(first.topUp.value);
    expect(Array.from(second.dataItems.manifest.rawId)).toEqual(
      Array.from(first.dataItems.manifest.rawId)
    );
  });

  it("persists a PendingUpload row keyed by manifestId BEFORE returning", async () => {
    // Spy on idb-keyval's set via the indexedDB factory: just round-trip the
    // value after runPreflight returns and verify the keyed row is present.
    const out = await runPreflight(makeForm(), makeDeps());

    const { getByWalletChain } = await import("./pending-uploads");
    const rows = await getByWalletChain({
      walletAddr: WALLET_ADDR,
      chainId: sepolia.id,
    });
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.id).toBe(out.manifestId);
    expect(row.manifestId).toBe(out.manifestId);
    expect(row.ivHex).toBe(out.ivHex);
    expect(row.burnerAddr).toBe(out.burnerAddr);
    expect(row.proxyAddr).toBe(out.proxyAddr);
    expect(row.status).toBe("preflight");
    // All four data-item blobs survive structured clone.
    expect(row.dataItems.publicMd.size).toBe(out.dataItems.publicMd.signedBytes.byteLength);
    expect(row.dataItems.privateEnc.size).toBe(out.dataItems.privateEnc.signedBytes.byteLength);
    expect(row.dataItems.metaEvidence.size).toBe(out.dataItems.metaEvidence.signedBytes.byteLength);
    expect(row.dataItems.manifest.size).toBe(out.dataItems.manifest.signedBytes.byteLength);
    // M12 needs the commit shape inside formArgs.
    const fa = row.formArgs as Record<string, unknown>;
    expect(fa.isFirstListing).toBe(true);
    expect(fa.registerSig).toBe(out.registerSig);
    expect(fa.turboTopUpWei).toBe(out.turboTopUpWei);
    expect(fa.extraStakeWei).toBe(12345n);
    expect((fa.topUp as { value: bigint }).value).toBe(out.topUp.value);
  });

  it("omits registerSig and flips isFirstListing on already-registered burners", async () => {
    const out = await runPreflight(
      makeForm(),
      makeDeps({
        registry: makeRegistry({
          burnerOwner: async () => WALLET_ADDR,
          proxyCodeSize: async () => 100n,
        }),
      })
    );
    expect(out.isFirstListing).toBe(false);
    expect(out.registerSig).toBeUndefined();
  });

  it("zeroes turboTopUpWei when the burner already has enough credit", async () => {
    // Each data item ~hundreds of bytes; cost ~100 winc/byte. Crank balance
    // above any plausible expectedBalanceWinc and watch the orchestrator
    // skip the top-up.
    pinTurbo({ costWincPerByte: 1n, balanceWinc: "10000000000000000000" });
    const out = await runPreflight(makeForm(), makeDeps());
    expect(out.turboTopUpWei).toBe(0n);
    expect(out.topUp.value).toBe(0n);
    // The `data` field is still the deterministic memo prefix (so M12 sees
    // a consistent shape and can decide to skip on `value == 0n`).
    expect(out.topUp.data.startsWith("0x")).toBe(true);
  });

  it("rejects empty title, oversized title, and empty private file", async () => {
    const deps = makeDeps();
    await expect(runPreflight({ ...makeForm(), title: "   " }, deps)).rejects.toThrow(
      /title is required/
    );
    await expect(runPreflight({ ...makeForm(), title: "x".repeat(33) }, deps)).rejects.toThrow(
      /title is too long/
    );
    await expect(
      runPreflight({ ...makeForm(), privateFile: new Uint8Array(0) }, deps)
    ).rejects.toThrow(/private file is empty/);
    await expect(
      runPreflight({ ...makeForm(), publicMd: new Uint8Array(0) }, deps)
    ).rejects.toThrow(/publicMd is empty/);
  });

  it("does NOT touch the wallet — no signTypedData on the wallet object", async () => {
    const burner = deriveBurner(BURNER_PRIVATE_KEY);
    // viem PrivateKeyAccount.signTypedData IS called for the burner's
    // RegisterBurner envelope. Spy on it to count: must be 1 (the burner's
    // own software-key sig) and exactly the RegisterBurner envelope —
    // nothing that would resurface as a wallet prompt in M13.
    const spy = vi.spyOn(burner.account, "signTypedData");
    await runPreflight(makeForm(), makeDeps({ burner }));
    expect(spy).toHaveBeenCalledTimes(1);
    const callArg = spy.mock.calls[0][0] as { primaryType: string };
    expect(callArg.primaryType).toBe("RegisterBurner");
  });
});

// Convenience re-export checks: makes barrel surface fail loud if a
// downstream rename slips past index.ts.
describe("barrel surface", () => {
  it("re-exports runPreflight and the supporting types from @/lib/publish", async () => {
    const mod = await import("./index");
    expect(typeof mod.runPreflight).toBe("function");
    expect(typeof mod.makeRegistryStateReader).toBe("function");
  });
});

// Silence an unused-import warning when typed-only re-export pruning kicks
// in under tsc isolation. `Hex` is consumed by hex-literal assertions above.
const _typeKeepalive: Hex = "0x00";
void _typeKeepalive;
