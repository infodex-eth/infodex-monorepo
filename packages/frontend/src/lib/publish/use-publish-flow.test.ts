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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeFunctionData,
  parseTransaction,
  stringToHex,
  type Address,
  type Hex,
} from "viem";
import { sepolia } from "viem/chains";

import {
  BurnerProxy,
  BurnerProxyFactory,
  BurnerRegistry,
  FHEListingsGate,
} from "@/contracts";
import { deriveBurner, encodeFundAndRegister } from "@/lib/burner";

import { _resetFhevmInstanceForTesting, _setSdkLoaderForTesting as setFheLoader } from "./fhe";
import { _resetTurboCachesForTesting, _setSdkLoaderForTesting as setTurboLoader } from "./turbo";
import { _resetStoreForTesting } from "./pending-uploads";
import {
  BURNER_DEPLOY_PROXY_GAS_LIMIT,
  BURNER_EXECUTE_BATCH_GAS_LIMIT,
  BURNER_TOPUP_GAS_LIMIT,
  DEFAULT_COMMIT_GAS_BUFFER_WEI,
  commitListing,
  runPreflight,
  type CommitListingDeps,
  type CommitPhase,
  type FundingPlan,
  type PublishFormInputs,
  type PreflightDeps,
  type PreflightOutput,
  type RegistryStateReader,
} from "./use-publish-flow";

// The REAL Sepolia config has no Turbo Payment Service since the
// payment.ardrive.dev DNS outage (2026-07 — default-disabled in
// chain-config.ts). These preflight tests exercise the BILLABLE Turbo paths
// on Sepolia through the real `turbo.ts`, so pin a base URL here; the
// null-default degradation itself is covered in `turbo.test.ts`.
vi.mock("@/lib/chain-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chain-config")>();
  return {
    ...actual,
    featuresFor: (chainId: number) =>
      // 11155111 = sepolia.id (literal: vi.mock factories hoist above imports).
      chainId === 11155111
        ? { ...actual.featuresFor(chainId), turboPaymentBaseUrl: "https://payment.ardrive.dev" }
        : actual.featuresFor(chainId),
  };
});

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
      }) as unknown as typeof import("@ardrive/turbo-sdk/web")
  );
}

function pinFetch(walletAddr: Address, freeUploadLimitBytes = 1) {
  // URL-aware: the upload service's /info advertises the free-tier limit; the
  // payment service's /info advertises the hosted wallet. Default free limit is
  // tiny (1) so the four small ANS-104 items are all billable — preserving the
  // top-up path the commit tests assert.
  vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown) => {
    const url = String(input);
    const body = url.includes("upload.ardrive.io")
      ? { freeUploadLimitBytes }
      : { addresses: { ethereum: walletAddr } };
    return { ok: true, json: async () => body } as Response;
  }) as unknown as typeof fetch);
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
    // M13 stakedWei extension — non-ABI value but travels with formArgs so the
    // publish page can pass it to commitListing without re-reading form state.
    expect(out.formArgs.stakedWei).toBe(12345n);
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
    // All four data-item byte arrays survive structured clone.
    expect(row.dataItems.publicMd.byteLength).toBe(out.dataItems.publicMd.signedBytes.byteLength);
    expect(row.dataItems.privateEnc.byteLength).toBe(out.dataItems.privateEnc.signedBytes.byteLength);
    expect(row.dataItems.metaEvidence.byteLength).toBe(out.dataItems.metaEvidence.signedBytes.byteLength);
    expect(row.dataItems.manifest.byteLength).toBe(out.dataItems.manifest.signedBytes.byteLength);
    // M12 needs the commit shape inside formArgs.
    const fa = row.formArgs as Record<string, unknown>;
    expect(fa.isFirstListing).toBe(true);
    expect(fa.registerSig).toBe(out.registerSig);
    expect(fa.turboTopUpWei).toBe(out.turboTopUpWei);
    expect(fa.extraStakeWei).toBe(12345n);
    expect((fa.topUp as { value: bigint }).value).toBe(out.topUp.value);
    // costWinc travels with the persisted row so M14's credit wait keys on it.
    expect((fa.topUp as { costWinc: bigint }).costWinc).toBe(out.topUp.costWinc);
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

  it("skips Turbo funding entirely when every data item fits the free tier (sub-limit ⇒ no top-up)", async () => {
    // Free limit larger than any of the four small ANS-104 items → cost 0 ⇒
    // expectedBalanceWinc 0 ⇒ turboTopUpWei 0. No funding tx, no credit poll,
    // and the Payment Service is never contacted — the topUp is the zero-shape.
    pinFetch(TURBO_HOSTED, 10_000_000);
    const out = await runPreflight(makeForm(), makeDeps());
    expect(out.topUp.costWinc).toBe(0n);
    expect(out.topUp.expectedBalanceWinc).toBe(0n);
    expect(out.turboTopUpWei).toBe(0n);
    expect(out.topUp.value).toBe(0n);
    expect(out.topUp.to).toBe(ZERO_ADDR);
    expect(out.topUp.data).toBe("0x");
  });

  it("free-tier preflight succeeds with the Payment Service fully unreachable (outage-proof)", async () => {
    // Simulates the payment.ardrive.dev DNS outage (2026-07): every Payment-
    // Service touch — the SDK's cost/balance/rate calls AND the raw `/info`
    // fetch — fails at the network layer with WebKit's literal error. Only the
    // upload service's `/info` (free-tier limit) answers. A publish whose four
    // items all fit the free tier must not notice.
    setTurboLoader(
      async () =>
        ({
          TurboFactory: {
            authenticated: () => ({
              getUploadCosts: async () => {
                throw new TypeError("Load failed");
              },
              getBalance: async () => {
                throw new TypeError("Load failed");
              },
              getWincForToken: async () => {
                throw new TypeError("Load failed");
              },
            }),
          },
        }) as unknown as typeof import("@ardrive/turbo-sdk/web")
    );
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown) => {
      const url = String(input);
      if (url.includes("upload.ardrive.io")) {
        return { ok: true, json: async () => ({ freeUploadLimitBytes: 10_000_000 }) } as Response;
      }
      throw new TypeError("Load failed");
    }) as unknown as typeof fetch);

    const out = await runPreflight(makeForm(), makeDeps());
    expect(out.turboTopUpWei).toBe(0n);
    expect(out.topUp.costWinc).toBe(0n);
    expect(out.topUp.value).toBe(0n);
    expect(out.topUp.to).toBe(ZERO_ADDR);
  });

  it("records the un-buffered costWinc and funds toward the larger buffer (>limit)", async () => {
    // Tiny free limit → every item billable. cost = sum(bytes)*1; the funded
    // target is the 1.1× buffer, strictly greater than costWinc — so a credited
    // balance landing a few winc short of the buffer still clears costWinc.
    pinFetch(TURBO_HOSTED, 1);
    pinTurbo({ costWincPerByte: 1n, balanceWinc: "0" });
    const out = await runPreflight(makeForm(), makeDeps());
    expect(out.topUp.costWinc).toBeGreaterThan(0n);
    expect(out.topUp.expectedBalanceWinc).toBeGreaterThan(out.topUp.costWinc);
    expect(out.turboTopUpWei).toBeGreaterThan(0n);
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
    expect(typeof mod.commitListing).toBe("function");
  });
});

// -----------------------------------------------------------------------------
// M12 — commitListing
// -----------------------------------------------------------------------------

const WALLET_TX_HASH: Hex = `0x${"e1".repeat(32)}` as Hex;
const RECEIPT: { status: "success" } = { status: "success" };

interface BurnerTxRecord {
  serialized: Hex;
  hash: Hex;
}

function makeMockPublicClient({
  burnerNonce = 7,
  maxFeePerGas = 30n * 10n ** 9n,
  maxPriorityFeePerGas = 2n * 10n ** 9n,
  onSendRaw,
}: {
  burnerNonce?: number;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  onSendRaw?: (serialized: Hex) => void;
} = {}) {
  const broadcast: BurnerTxRecord[] = [];
  let nextHashByte = 0xb0;
  const client = {
    getTransactionCount: vi.fn(async () => burnerNonce),
    estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas, maxPriorityFeePerGas })),
    waitForTransactionReceipt: vi.fn(async () => RECEIPT),
    sendRawTransaction: vi.fn(async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      onSendRaw?.(serializedTransaction);
      const hash = `0x${nextHashByte.toString(16).padStart(2, "0").repeat(32)}` as Hex;
      nextHashByte++;
      broadcast.push({ serialized: serializedTransaction, hash });
      return hash;
    }),
  };
  return { client, broadcast };
}

function makeMockWalletClient() {
  const calls: Array<{ to: Address; value: bigint; data?: Hex }> = [];
  const client = {
    sendTransaction: vi.fn(async (args: { to: Address; value: bigint; data?: Hex }) => {
      calls.push({ to: args.to, value: args.value, data: args.data });
      return WALLET_TX_HASH;
    }),
  };
  return { client, calls };
}

async function preflightFor({
  burner,
  registry,
  costWincPerByte,
  balanceWinc,
}: {
  burner: ReturnType<typeof deriveBurner>;
  registry?: RegistryStateReader;
  costWincPerByte?: bigint;
  balanceWinc?: string;
}): Promise<PreflightOutput> {
  if (costWincPerByte !== undefined || balanceWinc !== undefined) {
    pinTurbo({ costWincPerByte, balanceWinc });
  }
  return runPreflight(
    makeForm(),
    makeDeps({ burner, registry: registry ?? makeRegistry() }),
  );
}

describe("commitListing", () => {
  it("first-listing path: fires exactly 1 wallet tx + 3 burner txs in nonce order", async () => {
    const burner = deriveBurner(BURNER_PRIVATE_KEY);
    const preflight = await preflightFor({ burner });
    expect(preflight.isFirstListing).toBe(true);
    expect(preflight.turboTopUpWei).toBeGreaterThan(0n);

    const { client: publicClient, broadcast } = makeMockPublicClient();
    const { client: walletClient, calls: walletCalls } = makeMockWalletClient();

    const out = await commitListing(
      { preflight, stakedWei: 42_000n },
      {
        burner,
        walletClient: walletClient as unknown as CommitListingDeps["walletClient"],
        walletAddr: WALLET_ADDR,
        walletChain: sepolia,
        publicClient: publicClient as unknown as CommitListingDeps["publicClient"],
        chainId: sepolia.id,
      },
    );

    // Single wallet popup — the load-bearing invariant.
    expect(walletCalls).toHaveLength(1);
    // Three burner-signed broadcasts: top-up, deployProxy, executeBatch.
    expect(broadcast).toHaveLength(3);
    expect(out.walletTxHash).toBe(WALLET_TX_HASH);
    expect(out.topUpTxHash).toBe(broadcast[0].hash);
    expect(out.deployProxyTxHash).toBe(broadcast[1].hash);
    expect(out.executeBatchTxHash).toBe(broadcast[2].hash);

    // Wallet pop targets the registry and carries fundAndRegister calldata.
    const walletCall = walletCalls[0];
    expect(walletCall.to.toLowerCase()).toBe(BurnerRegistry.address.toLowerCase());
    expect(walletCall.data).toBe(
      encodeFundAndRegister({ burnerEOA: preflight.burnerAddr, sig: preflight.registerSig as Hex }),
    );

    // Wallet value = deployGas + listingGas + topUpGas + turboTopUp + stake + buffer
    // (all gas ceilings priced at the mocked maxFeePerGas of 30 gwei).
    const maxFeePerGas = 30n * 10n ** 9n;
    const expectedValue =
      maxFeePerGas * BURNER_DEPLOY_PROXY_GAS_LIMIT +
      maxFeePerGas * BURNER_EXECUTE_BATCH_GAS_LIMIT +
      maxFeePerGas * BURNER_TOPUP_GAS_LIMIT +
      preflight.turboTopUpWei +
      42_000n +
      DEFAULT_COMMIT_GAS_BUFFER_WEI;
    expect(walletCall.value).toBe(expectedValue);

    // Nonces increment monotonically from the pending-nonce read (7, 8, 9).
    const nonces = broadcast.map((b) => parseTransaction(b.serialized).nonce);
    expect(nonces).toEqual([7, 8, 9]);

    // Top-up tx hits the Payment Service hosted wallet with the destination
    // memo data field; deployProxy hits the factory with deployProxy calldata;
    // executeBatch hits the predicted proxy with executeBatch([createListing]).
    const topUp = parseTransaction(broadcast[0].serialized);
    expect(topUp.to?.toLowerCase()).toBe(TURBO_HOSTED.toLowerCase());
    expect(topUp.value).toBe(preflight.turboTopUpWei);
    expect(topUp.data).toBe(preflight.topUp.data);

    const deploy = parseTransaction(broadcast[1].serialized);
    expect(deploy.to?.toLowerCase()).toBe(BurnerProxyFactory.address.toLowerCase());
    const decodedDeploy = decodeFunctionData({
      abi: BurnerProxyFactory.abi,
      data: deploy.data as Hex,
    });
    expect(decodedDeploy.functionName).toBe("deployProxy");
    expect(decodedDeploy.args).toEqual([preflight.burnerAddr]);

    const batch = parseTransaction(broadcast[2].serialized);
    expect(batch.to?.toLowerCase()).toBe(preflight.proxyAddr.toLowerCase());
    expect(batch.value).toBe(42_000n);
    const decodedBatch = decodeFunctionData({
      abi: BurnerProxy.abi,
      data: batch.data as Hex,
    });
    expect(decodedBatch.functionName).toBe("executeBatch");
    const innerCalls = decodedBatch.args[0] as ReadonlyArray<{
      to: Address;
      value: bigint;
      data: Hex;
    }>;
    expect(innerCalls).toHaveLength(1);
    expect(innerCalls[0].to.toLowerCase()).toBe(FHEListingsGate.address.toLowerCase());
    expect(innerCalls[0].value).toBe(42_000n);
    const inner = decodeFunctionData({
      abi: FHEListingsGate.abi,
      data: innerCalls[0].data,
    });
    expect(inner.functionName).toBe("createListing");
    expect(inner.args[8]).toBe(preflight.manifestId);
    expect(inner.args[7]).toBe(preflight.ivHex);
  });

  it("subsequent-listing path: skips deployProxy + uses raw value transfer", async () => {
    const burner = deriveBurner(BURNER_PRIVATE_KEY);
    const preflight = await preflightFor({
      burner,
      registry: makeRegistry({
        burnerOwner: async () => WALLET_ADDR,
        proxyCodeSize: async () => 100n,
      }),
    });
    expect(preflight.isFirstListing).toBe(false);
    expect(preflight.registerSig).toBeUndefined();

    const { client: publicClient, broadcast } = makeMockPublicClient();
    const { client: walletClient, calls: walletCalls } = makeMockWalletClient();

    const out = await commitListing(
      { preflight, stakedWei: 0n },
      {
        burner,
        walletClient: walletClient as unknown as CommitListingDeps["walletClient"],
        walletAddr: WALLET_ADDR,
        walletChain: sepolia,
        publicClient: publicClient as unknown as CommitListingDeps["publicClient"],
        chainId: sepolia.id,
      },
    );

    // One wallet popup, two burner txs (top-up + executeBatch). No deployProxy.
    expect(walletCalls).toHaveLength(1);
    expect(broadcast).toHaveLength(2);
    expect(out.deployProxyTxHash).toBeUndefined();

    // Wallet pop is a raw value transfer to the burner EOA — no calldata.
    expect(walletCalls[0].to.toLowerCase()).toBe(preflight.burnerAddr.toLowerCase());
    expect(walletCalls[0].data).toBeUndefined();

    // Wallet value excludes deployGas on the subsequent path.
    const maxFeePerGas = 30n * 10n ** 9n;
    const expectedValue =
      maxFeePerGas * BURNER_EXECUTE_BATCH_GAS_LIMIT +
      maxFeePerGas * BURNER_TOPUP_GAS_LIMIT +
      preflight.turboTopUpWei +
      0n +
      DEFAULT_COMMIT_GAS_BUFFER_WEI;
    expect(walletCalls[0].value).toBe(expectedValue);
  });

  it("skips the top-up tx when the burner already has enough Turbo credit", async () => {
    const burner = deriveBurner(BURNER_PRIVATE_KEY);
    const preflight = await preflightFor({
      burner,
      costWincPerByte: 1n,
      balanceWinc: "10000000000000000000",
    });
    expect(preflight.turboTopUpWei).toBe(0n);

    const { client: publicClient, broadcast } = makeMockPublicClient();
    const { client: walletClient } = makeMockWalletClient();

    const out = await commitListing(
      { preflight, stakedWei: 1n },
      {
        burner,
        walletClient: walletClient as unknown as CommitListingDeps["walletClient"],
        walletAddr: WALLET_ADDR,
        walletChain: sepolia,
        publicClient: publicClient as unknown as CommitListingDeps["publicClient"],
        chainId: sepolia.id,
      },
    );

    // First listing path with no top-up → 2 burner txs (deployProxy + executeBatch).
    expect(broadcast).toHaveLength(2);
    expect(out.topUpTxHash).toBeUndefined();
    expect(out.deployProxyTxHash).toBe(broadcast[0].hash);
    expect(out.executeBatchTxHash).toBe(broadcast[1].hash);
  });

  it("persists topUpTxId + raw signed bytes into the IDB row for M14 resume", async () => {
    const burner = deriveBurner(BURNER_PRIVATE_KEY);
    const preflight = await preflightFor({ burner });

    const { client: publicClient, broadcast } = makeMockPublicClient();
    const { client: walletClient } = makeMockWalletClient();

    await commitListing(
      { preflight, stakedWei: 0n },
      {
        burner,
        walletClient: walletClient as unknown as CommitListingDeps["walletClient"],
        walletAddr: WALLET_ADDR,
        walletChain: sepolia,
        publicClient: publicClient as unknown as CommitListingDeps["publicClient"],
        chainId: sepolia.id,
      },
    );

    const { getByWalletChain } = await import("./pending-uploads");
    const rows = await getByWalletChain({ walletAddr: WALLET_ADDR, chainId: sepolia.id });
    expect(rows).toHaveLength(1);
    const fa = rows[0].formArgs as Record<string, unknown>;
    expect(fa.topUpTxId).toBe(broadcast[0].hash);
    expect(fa.topUpSignedTxBytes).toBe(broadcast[0].serialized);
    expect(rows[0].status).toBe("committed");
  });

  it("rejects first-listing commit when registerSig was stripped from preflight output", async () => {
    const burner = deriveBurner(BURNER_PRIVATE_KEY);
    const preflight = await preflightFor({ burner });
    const broken: PreflightOutput = { ...preflight, registerSig: undefined };

    const { client: publicClient } = makeMockPublicClient();
    const { client: walletClient } = makeMockWalletClient();

    await expect(
      commitListing(
        { preflight: broken, stakedWei: 0n },
        {
          burner,
          walletClient: walletClient as unknown as CommitListingDeps["walletClient"],
          walletAddr: WALLET_ADDR,
          walletChain: sepolia,
          publicClient: publicClient as unknown as CommitListingDeps["publicClient"],
          chainId: sepolia.id,
        },
      ),
    ).rejects.toThrow(/registerSig is missing/);
  });
});

// -----------------------------------------------------------------------------
// M23.11 A1 — awaitingWallet itemised funding plan (display-only)
// -----------------------------------------------------------------------------
//
// The status panel renders the plan emitted on the `awaitingWallet` phase. These
// tests pin that payload: the gas ceilings / Turbo top-up / stake / buffer line
// items, and the load-bearing acceptance criterion that the plan's
// `walletTxValue` is EXACTLY the value the single wallet popup forwards — and
// that the displayed line items reconstruct that total in every branch.

describe("commitListing awaitingWallet funding plan (A1)", () => {
  const MAX_FEE = 30n * 10n ** 9n; // makeMockPublicClient default maxFeePerGas

  function awaitingPlan(onPhase: ReturnType<typeof vi.fn>): FundingPlan {
    const call = onPhase.mock.calls.find(
      ([p]) => (p as CommitPhase).kind === "awaitingWallet",
    );
    if (!call) throw new Error("no awaitingWallet phase was emitted");
    return (call[0] as Extract<CommitPhase, { kind: "awaitingWallet" }>).plan;
  }

  /** Reconstruct the wallet value from the plan's own line items using the same
   *  branch gating commitListing applies (deploy gas first-listing only; top-up
   *  gas only when a top-up is needed). This mirrors the status panel's render. */
  function sumPlan(plan: FundingPlan): bigint {
    const topUpNeeded = plan.turboTopUpWei > 0n;
    return (
      plan.stakedWei +
      plan.listingGasCeilingWei +
      plan.gasBufferWei +
      plan.turboTopUpWei +
      (plan.isFirstListing ? plan.deployGasCeilingWei : 0n) +
      (topUpNeeded ? plan.topUpGasCeilingWei : 0n)
    );
  }

  it("first-listing: itemises stake + all gas ceilings + Turbo top-up, summing to walletTxValue", async () => {
    const burner = deriveBurner(BURNER_PRIVATE_KEY);
    const preflight = await preflightFor({ burner });
    expect(preflight.isFirstListing).toBe(true);
    expect(preflight.turboTopUpWei).toBeGreaterThan(0n);

    const { client: publicClient } = makeMockPublicClient();
    const { client: walletClient, calls: walletCalls } = makeMockWalletClient();
    const onPhase = vi.fn();

    await commitListing(
      { preflight, stakedWei: 42_000n, onPhase },
      {
        burner,
        walletClient: walletClient as unknown as CommitListingDeps["walletClient"],
        walletAddr: WALLET_ADDR,
        walletChain: sepolia,
        publicClient: publicClient as unknown as CommitListingDeps["publicClient"],
        chainId: sepolia.id,
      },
    );

    const plan = awaitingPlan(onPhase);
    expect(plan.isFirstListing).toBe(true);
    expect(plan.stakedWei).toBe(42_000n);
    expect(plan.deployGasCeilingWei).toBe(MAX_FEE * BURNER_DEPLOY_PROXY_GAS_LIMIT);
    expect(plan.listingGasCeilingWei).toBe(MAX_FEE * BURNER_EXECUTE_BATCH_GAS_LIMIT);
    expect(plan.topUpGasCeilingWei).toBe(MAX_FEE * BURNER_TOPUP_GAS_LIMIT);
    expect(plan.turboTopUpWei).toBe(preflight.turboTopUpWei);
    expect(plan.gasBufferWei).toBe(DEFAULT_COMMIT_GAS_BUFFER_WEI);
    // Y is EXACTLY the value the wallet popup forwards — display-only, no drift.
    expect(plan.walletTxValue).toBe(walletCalls[0].value);
    // …and the rendered line items reconstruct that exact total.
    expect(sumPlan(plan)).toBe(plan.walletTxValue);
  });

  it("subsequent-listing: reports the deploy ceiling but omits it from the wallet total", async () => {
    const burner = deriveBurner(BURNER_PRIVATE_KEY);
    const preflight = await preflightFor({
      burner,
      registry: makeRegistry({
        burnerOwner: async () => WALLET_ADDR,
        proxyCodeSize: async () => 100n,
      }),
    });
    expect(preflight.isFirstListing).toBe(false);

    const { client: publicClient } = makeMockPublicClient();
    const { client: walletClient, calls: walletCalls } = makeMockWalletClient();
    const onPhase = vi.fn();

    await commitListing(
      { preflight, stakedWei: 7n, onPhase },
      {
        burner,
        walletClient: walletClient as unknown as CommitListingDeps["walletClient"],
        walletAddr: WALLET_ADDR,
        walletChain: sepolia,
        publicClient: publicClient as unknown as CommitListingDeps["publicClient"],
        chainId: sepolia.id,
      },
    );

    const plan = awaitingPlan(onPhase);
    expect(plan.isFirstListing).toBe(false);
    expect(plan.walletTxValue).toBe(walletCalls[0].value);
    expect(sumPlan(plan)).toBe(plan.walletTxValue);
    // Total excludes proxy-deploy gas on the subsequent path (the UI hides the row).
    expect(plan.walletTxValue).toBe(
      plan.stakedWei +
        plan.listingGasCeilingWei +
        plan.topUpGasCeilingWei +
        plan.turboTopUpWei +
        plan.gasBufferWei,
    );
  });

  it("no-topup: zeroes turboTopUpWei and omits the Turbo top-up + its gas from the total", async () => {
    const burner = deriveBurner(BURNER_PRIVATE_KEY);
    const preflight = await preflightFor({
      burner,
      costWincPerByte: 1n,
      balanceWinc: "10000000000000000000",
    });
    expect(preflight.turboTopUpWei).toBe(0n);

    const { client: publicClient } = makeMockPublicClient();
    const { client: walletClient, calls: walletCalls } = makeMockWalletClient();
    const onPhase = vi.fn();

    await commitListing(
      { preflight, stakedWei: 1n, onPhase },
      {
        burner,
        walletClient: walletClient as unknown as CommitListingDeps["walletClient"],
        walletAddr: WALLET_ADDR,
        walletChain: sepolia,
        publicClient: publicClient as unknown as CommitListingDeps["publicClient"],
        chainId: sepolia.id,
      },
    );

    const plan = awaitingPlan(onPhase);
    expect(plan.turboTopUpWei).toBe(0n);
    expect(plan.isFirstListing).toBe(true);
    expect(plan.walletTxValue).toBe(walletCalls[0].value);
    expect(sumPlan(plan)).toBe(plan.walletTxValue);
    // First-listing, no top-up → total = stake + deploy + listing + buffer only.
    expect(plan.walletTxValue).toBe(
      plan.stakedWei +
        plan.deployGasCeilingWei +
        plan.listingGasCeilingWei +
        plan.gasBufferWei,
    );
  });
});

// Silence an unused-import warning when typed-only re-export pruning kicks
// in under tsc isolation. `Hex` is consumed by hex-literal assertions above.
const _typeKeepalive: Hex = "0x00";
void _typeKeepalive;
