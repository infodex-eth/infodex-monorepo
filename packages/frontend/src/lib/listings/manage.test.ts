// Tests for the M13.1 publisher stake controls.
//
// Pure encoder asserts pin the calldata shape against the deployed ABI.
// Integration asserts pin the wallet-popup invariant: zero popups when
// the burner can cover, exactly one popup otherwise; nonce locked once;
// `BurnerProxy.executeBatch` is the only tx that hits `sendRawTransaction`.
//
// The silent-delist fix adds three guard rails to `executeBurnerBatch`, each
// pinned below: `ensureBurnerStack` provisioning (a codeless proxy swallows
// the batch as a successful no-op), a pre-broadcast simulate that rethrows
// decoded reverts but tolerates transport faults, and an executeBatch
// receipt-await that throws on a reverted status.

import { describe, expect, it, vi } from "vitest";
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeFunctionData,
  encodeFunctionData,
  parseTransaction,
  type Address,
  type Hex,
} from "viem";
import { sepolia } from "viem/chains";

import { BurnerProxy, BurnerProxyFactory, BurnerRegistry, FHEListingsGate } from "@/contracts";
import { deriveBurner } from "@/lib/burner";

import {
  delistListing,
  encodeCreateListingCall,
  encodeDelistListingCall,
  encodeTopUpStakeCall,
  executeBurnerBatch,
  relistWithDifferentStake,
  RELIST_TURBO_TOPUP_GAS_LIMIT,
  STAKE_BATCH_GAS_LIMIT,
  topUpListingStake,
  type ReListCreateArgs,
  type StakeOpDeps,
} from "./manage";

const BURNER_PRIVATE_KEY = new Uint8Array(32);
for (let i = 0; i < 32; i++) BURNER_PRIVATE_KEY[i] = i + 1;

const WALLET_ADDR: Address = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PROXY_ADDR: Address = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ZERO_ADDR: Address = "0x0000000000000000000000000000000000000000";
const WALLET_TX_HASH: Hex = "0xcafebabe" + "00".repeat(28) as Hex;

/** Non-empty runtime bytecode — `ensureBurnerStack`'s "proxy deployed" case. */
const DEPLOYED_CODE: Hex = "0x60806040";

/** A viem-shaped decoded revert: `ContractFunctionRevertedError` nested under a
 *  `BaseError` cause chain, exactly how `simulateContract` surfaces a revert. */
function revertError(): BaseError {
  const reverted = new ContractFunctionRevertedError({
    abi: [],
    functionName: "executeBatch",
    message: "custom error NotPublisher()",
  });
  return new BaseError("execution reverted", { cause: reverted });
}

function makeMockPublicClient({
  burnerNonce = 7n,
  maxFeePerGas = 30_000_000_000n,
  maxPriorityFeePerGas = 1_000_000_000n,
  burnerBalance = 0n,
  burnerOwner = WALLET_ADDR,
  proxyCode = DEPLOYED_CODE,
  simulateError,
  receiptStatus = "success",
}: {
  burnerNonce?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  burnerBalance?: bigint;
  /** `BurnerRegistry.burnerOwner(burner)` — zero address ⇒ needs register. */
  burnerOwner?: Address;
  /** `getCode(predictedProxy)` — `"0x"` ⇒ needs deploy. Defaults deployed so
   *  the pre-fix tests keep their tx counts (ensure = 2 reads, 0 txs). */
  proxyCode?: Hex;
  /** When set, `simulateContract` rejects with this error. */
  simulateError?: unknown;
  /** Receipt status returned for every awaited tx. */
  receiptStatus?: "success" | "reverted";
} = {}) {
  const broadcast: Array<{ serialized: Hex; hash: Hex }> = [];
  let nextHashByte = 0xb0;
  const client = {
    getTransactionCount: vi.fn(async () => burnerNonce),
    getBalance: vi.fn(async () => burnerBalance),
    estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas, maxPriorityFeePerGas })),
    waitForTransactionReceipt: vi.fn(async () => ({
      status: receiptStatus,
      type: "eip1559" as const,
    })),
    readContract: vi.fn(async () => burnerOwner),
    getCode: vi.fn(async () => proxyCode),
    simulateContract: vi.fn(async () => {
      if (simulateError !== undefined) throw simulateError;
      return {};
    }),
    sendRawTransaction: vi.fn(async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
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

function makeDeps(clientCfg: Parameters<typeof makeMockPublicClient>[0] = {}): StakeOpDeps {
  const burner = deriveBurner(BURNER_PRIVATE_KEY);
  const { client: publicClient } = makeMockPublicClient(clientCfg);
  const { client: walletClient } = makeMockWalletClient();
  return {
    burner,
    walletClient: walletClient as unknown as StakeOpDeps["walletClient"],
    walletAddr: WALLET_ADDR,
    walletChain: sepolia,
    publicClient: publicClient as unknown as StakeOpDeps["publicClient"],
    chainId: sepolia.id,
    proxyAddr: PROXY_ADDR,
  };
}

const SAMPLE_CREATE_ARGS: ReListCreateArgs = {
  title: `0x${"61".repeat(32)}`,
  priceCentsUSD: 1999n,
  copies: 0,
  releaseStrategy: 1,
  numCopies: 0n,
  inputKeyCt: `0x${"ab".repeat(32)}`,
  inputProof: "0xdeadbeef",
  iv: `0x${"99".repeat(12)}`,
  manifestId: `0x${"11".repeat(32)}`,
  metaEvidenceURI: "https://arweave.net/mock-manifest",
  stakedWei: 50_000n,
};

describe("encodeTopUpStakeCall", () => {
  it("matches encodeFunctionData against FHEListingsGate.abi", () => {
    const call = encodeTopUpStakeCall({ listingIdx: 42n, addedStakeWei: 1_000n });
    expect(call.to.toLowerCase()).toBe(FHEListingsGate.address.toLowerCase());
    expect(call.value).toBe(1_000n);
    expect(call.data).toBe(
      encodeFunctionData({
        abi: FHEListingsGate.abi,
        functionName: "topUpStake",
        args: [42n],
      }),
    );
  });
});

describe("encodeDelistListingCall", () => {
  it("emits zero value and matches ABI calldata", () => {
    const call = encodeDelistListingCall({ listingIdx: 7n });
    expect(call.to.toLowerCase()).toBe(FHEListingsGate.address.toLowerCase());
    expect(call.value).toBe(0n);
    expect(call.data).toBe(
      encodeFunctionData({
        abi: FHEListingsGate.abi,
        functionName: "delistListing",
        args: [7n],
      }),
    );
  });
});

describe("encodeCreateListingCall", () => {
  it("forwards stakedWei as the inner value and tuples args positionally", () => {
    const call = encodeCreateListingCall(SAMPLE_CREATE_ARGS);
    expect(call.value).toBe(50_000n);
    const decoded = decodeFunctionData({ abi: FHEListingsGate.abi, data: call.data });
    expect(decoded.functionName).toBe("createListing");
    // The positional args land in the same order the ABI expects.
    expect(decoded.args?.[0]).toBe(SAMPLE_CREATE_ARGS.title);
    expect(decoded.args?.[1]).toBe(SAMPLE_CREATE_ARGS.priceCentsUSD);
    expect(decoded.args?.[8]).toBe(SAMPLE_CREATE_ARGS.manifestId);
  });
});

describe("executeBurnerBatch", () => {
  it("silent path: burner-only broadcast when walletTopUpWei is 0", async () => {
    const deps = makeDeps();
    const sendWallet = (deps.walletClient as unknown as ReturnType<typeof makeMockWalletClient>["client"]).sendTransaction;
    const sendRaw = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction;

    const result = await executeBurnerBatch(
      {
        calls: [encodeDelistListingCall({ listingIdx: 1n })],
        executeBatchValueWei: 0n,
        walletTopUpWei: 0n,
      },
      deps,
    );

    expect(sendWallet).toHaveBeenCalledTimes(0);
    expect(sendRaw).toHaveBeenCalledTimes(1);
    expect(result.walletTxHash).toBeUndefined();
    expect(result.executeBatchTxHash).toMatch(/^0x[0-9a-f]{64}$/);

    // ensureBurnerStack's already-provisioned fast path: reads only.
    const pub = deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"];
    expect(pub.readContract).toHaveBeenCalledTimes(1); // burnerOwner
    expect(pub.getCode).toHaveBeenCalledTimes(1); // proxy code
  });

  it("awaits the executeBatch receipt before resolving (post-mining refresh)", async () => {
    const deps = makeDeps();
    const wait = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"])
      .waitForTransactionReceipt;

    const result = await executeBurnerBatch(
      {
        calls: [encodeDelistListingCall({ listingIdx: 1n })],
        executeBatchValueWei: 0n,
        walletTopUpWei: 0n,
      },
      deps,
    );

    expect(wait).toHaveBeenCalledWith({ hash: result.executeBatchTxHash });
  });

  it("throws when the executeBatch receipt status is reverted", async () => {
    const deps = makeDeps({ receiptStatus: "reverted" });

    await expect(
      executeBurnerBatch(
        {
          calls: [encodeDelistListingCall({ listingIdx: 1n })],
          executeBatchValueWei: 0n,
          walletTopUpWei: 0n,
        },
        deps,
      ),
    ).rejects.toThrow(/reverted on-chain/);
  });

  it("rethrows a simulated revert and never broadcasts", async () => {
    const deps = makeDeps({ simulateError: revertError() });
    const sendRaw = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction;

    await expect(
      executeBurnerBatch(
        {
          calls: [encodeDelistListingCall({ listingIdx: 1n })],
          executeBatchValueWei: 0n,
          walletTopUpWei: 0n,
        },
        deps,
      ),
    ).rejects.toThrow("execution reverted");
    expect(sendRaw).toHaveBeenCalledTimes(0);
  });

  it("tolerates a simulate transport fault and still broadcasts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const deps = makeDeps({ simulateError: new Error("fetch failed") });
      const sendRaw = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction;

      await executeBurnerBatch(
        {
          calls: [encodeDelistListingCall({ listingIdx: 1n })],
          executeBatchValueWei: 0n,
          walletTopUpWei: 0n,
        },
        deps,
      );

      expect(sendRaw).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("provisions an unregistered burner stack first: register popup → deploy → batch", async () => {
    // The silent-delist bug: an unregistered burner / codeless proxy swallows
    // the batch as a successful no-op tx. The batch must provision first.
    const deps = makeDeps({ burnerOwner: ZERO_ADDR, proxyCode: "0x" });
    const sendWallet = (deps.walletClient as unknown as ReturnType<typeof makeMockWalletClient>["client"]).sendTransaction;
    const sendRaw = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction;

    await executeBurnerBatch(
      {
        calls: [encodeDelistListingCall({ listingIdx: 1n })],
        executeBatchValueWei: 0n,
        walletTopUpWei: 0n,
      },
      deps,
    );

    // One wallet popup: fundAndRegister on the REGISTRY (not a raw burner top-up).
    expect(sendWallet).toHaveBeenCalledTimes(1);
    expect((sendWallet.mock.calls[0][0].to as string).toLowerCase()).toBe(
      BurnerRegistry.address.toLowerCase(),
    );
    // Two burner broadcasts: deployProxy (factory), then executeBatch (proxy).
    expect(sendRaw).toHaveBeenCalledTimes(2);
    const deployTx = parseTransaction(
      sendRaw.mock.calls[0][0].serializedTransaction as Hex,
    );
    expect(deployTx.to?.toLowerCase()).toBe(BurnerProxyFactory.address.toLowerCase());
    const batchTx = parseTransaction(
      sendRaw.mock.calls[1][0].serializedTransaction as Hex,
    );
    expect(batchTx.to?.toLowerCase()).toBe(PROXY_ADDR.toLowerCase());
    // The register popup precedes both broadcasts.
    expect(sendWallet.mock.invocationCallOrder[0]).toBeLessThan(
      sendRaw.mock.invocationCallOrder[0],
    );
  });

  it("popup path: one wallet sendTransaction precedes the burner broadcast", async () => {
    const deps = makeDeps();
    const sendWallet = (deps.walletClient as unknown as ReturnType<typeof makeMockWalletClient>["client"]).sendTransaction;
    const sendRaw = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction;

    const result = await executeBurnerBatch(
      {
        calls: [encodeDelistListingCall({ listingIdx: 1n })],
        executeBatchValueWei: 0n,
        walletTopUpWei: 12_345n,
      },
      deps,
    );

    expect(sendWallet).toHaveBeenCalledTimes(1);
    expect(sendWallet.mock.calls[0][0]).toMatchObject({
      to: deps.burner.address,
      value: 12_345n,
    });
    expect(sendRaw).toHaveBeenCalledTimes(1);
    expect(result.walletTxHash).toBe(WALLET_TX_HASH);
  });

  it("broadcast carries executeBatch(Call[]) calldata addressed to proxyAddr", async () => {
    const deps = makeDeps();
    const calls = [encodeDelistListingCall({ listingIdx: 9n })];
    await executeBurnerBatch(
      { calls, executeBatchValueWei: 0n, walletTopUpWei: 0n },
      deps,
    );

    const broadcast = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction.mock.calls[0][0]
      .serializedTransaction as Hex;
    const parsed = parseTransaction(broadcast);
    expect(parsed.to?.toLowerCase()).toBe(PROXY_ADDR.toLowerCase());
    const inner = decodeFunctionData({ abi: BurnerProxy.abi, data: parsed.data as Hex });
    expect(inner.functionName).toBe("executeBatch");
    const innerCalls = inner.args?.[0] as ReadonlyArray<{ to: Address; value: bigint; data: Hex }>;
    expect(innerCalls).toHaveLength(1);
    expect(innerCalls[0].to.toLowerCase()).toBe(FHEListingsGate.address.toLowerCase());
  });
});

describe("topUpListingStake", () => {
  it("no popup when burner balance covers added stake + gas", async () => {
    const deps = makeDeps();
    const sendWallet = (deps.walletClient as unknown as ReturnType<typeof makeMockWalletClient>["client"]).sendTransaction;

    await topUpListingStake(
      {
        listingIdx: 3n,
        addedStakeWei: 1_000n,
        burnerBalanceWei: 10n ** 18n,
        maxFeePerGas: 30_000_000_000n,
      },
      deps,
    );

    expect(sendWallet).toHaveBeenCalledTimes(0);
  });

  it("popup when burner balance is short of added stake + gas", async () => {
    const deps = makeDeps();
    const sendWallet = (deps.walletClient as unknown as ReturnType<typeof makeMockWalletClient>["client"]).sendTransaction;
    const maxFeePerGas = 30_000_000_000n;
    const addedStakeWei = 5_000_000_000_000_000n;
    const gasCeiling = maxFeePerGas * STAKE_BATCH_GAS_LIMIT;
    const required = addedStakeWei + gasCeiling;
    const burnerBalanceWei = required - 1n;

    await topUpListingStake(
      { listingIdx: 3n, addedStakeWei, burnerBalanceWei, maxFeePerGas },
      deps,
    );

    expect(sendWallet).toHaveBeenCalledTimes(1);
    const popupValue = sendWallet.mock.calls[0][0].value as bigint;
    expect(popupValue).toBeGreaterThan(0n);
  });
});

describe("delistListing", () => {
  it("appends a wallet sweep of the refund (+ stranded proxy balance) after delist; outer value 0n (M-LOCK1)", async () => {
    const deps = makeDeps();
    const stakedWei = 9_000_000_000_000_000n; // refunded to the proxy by delist
    const proxyBalanceWei = 1_000n; // stranded by an earlier standalone delist
    await delistListing(
      {
        listingIdx: 5n,
        stakedWei,
        proxyBalanceWei,
        burnerBalanceWei: 10n ** 18n,
        maxFeePerGas: 30_000_000_000n,
      },
      deps,
    );

    const broadcast = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction.mock.calls[0][0]
      .serializedTransaction as Hex;
    const parsed = parseTransaction(broadcast);
    // Outer executeBatch value stays 0n — the sweep is funded by the proxy's own
    // refund balance, not forwarded from the burner. viem omits a 0n value.
    expect(parsed.value ?? 0n).toBe(0n);
    const inner = decodeFunctionData({ abi: BurnerProxy.abi, data: parsed.data as Hex });
    const innerCalls = inner.args?.[0] as ReadonlyArray<{ to: Address; value: bigint; data: Hex }>;
    expect(innerCalls).toHaveLength(2);
    // First entry: the delist itself (zero value).
    const decoded = decodeFunctionData({ abi: FHEListingsGate.abi, data: innerCalls[0].data });
    expect(decoded.functionName).toBe("delistListing");
    expect(decoded.args?.[0]).toBe(5n);
    expect(innerCalls[0].value).toBe(0n);
    // Second entry: sweep the WHOLE post-refund proxy balance to the WALLET.
    expect(innerCalls[1].to.toLowerCase()).toBe(WALLET_ADDR.toLowerCase());
    expect(innerCalls[1].value).toBe(proxyBalanceWei + stakedWei);
    expect(innerCalls[1].data).toBe("0x");
  });

  it("omits the sweep entry when there is nothing to return", async () => {
    const deps = makeDeps();
    await delistListing(
      {
        listingIdx: 5n,
        stakedWei: 0n,
        proxyBalanceWei: 0n,
        burnerBalanceWei: 10n ** 18n,
        maxFeePerGas: 30_000_000_000n,
      },
      deps,
    );

    const broadcast = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction.mock.calls[0][0]
      .serializedTransaction as Hex;
    const parsed = parseTransaction(broadcast);
    expect(parsed.value ?? 0n).toBe(0n);
    const inner = decodeFunctionData({ abi: BurnerProxy.abi, data: parsed.data as Hex });
    const innerCalls = inner.args?.[0] as ReadonlyArray<{ to: Address; value: bigint; data: Hex }>;
    expect(innerCalls).toHaveLength(1);
    const decoded = decodeFunctionData({ abi: FHEListingsGate.abi, data: innerCalls[0].data });
    expect(decoded.functionName).toBe("delistListing");
    expect(decoded.args?.[0]).toBe(5n);
  });
});

describe("relistWithDifferentStake", () => {
  it("two-call batch in [delist, create] order; outer value covers shortfall only", async () => {
    const deps = makeDeps();
    const oldStakedWei = 30_000n;
    const newCreateArgs = { ...SAMPLE_CREATE_ARGS, stakedWei: 50_000n };
    const shortfall = newCreateArgs.stakedWei - oldStakedWei;

    await relistWithDifferentStake(
      {
        oldListingIdx: 11n,
        oldStakedWei,
        newCreateArgs,
        burnerBalanceWei: 10n ** 18n,
        maxFeePerGas: 30_000_000_000n,
      },
      deps,
    );

    const broadcast = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction.mock.calls[0][0]
      .serializedTransaction as Hex;
    const parsed = parseTransaction(broadcast);
    expect(parsed.value).toBe(shortfall);
    const inner = decodeFunctionData({ abi: BurnerProxy.abi, data: parsed.data as Hex });
    const innerCalls = inner.args?.[0] as ReadonlyArray<{ to: Address; value: bigint; data: Hex }>;
    expect(innerCalls).toHaveLength(2);
    const first = decodeFunctionData({ abi: FHEListingsGate.abi, data: innerCalls[0].data });
    expect(first.functionName).toBe("delistListing");
    expect(first.args?.[0]).toBe(11n);
    const second = decodeFunctionData({ abi: FHEListingsGate.abi, data: innerCalls[1].data });
    expect(second.functionName).toBe("createListing");
    expect(innerCalls[1].value).toBe(newCreateArgs.stakedWei);
  });

  it("new stake equal to or below old stake → outer executeBatch value is 0n", async () => {
    const deps = makeDeps();
    const newCreateArgs = { ...SAMPLE_CREATE_ARGS, stakedWei: 30_000n };

    await relistWithDifferentStake(
      {
        oldListingIdx: 11n,
        oldStakedWei: 50_000n,
        newCreateArgs,
        burnerBalanceWei: 10n ** 18n,
        maxFeePerGas: 30_000_000_000n,
      },
      deps,
    );

    const broadcast = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction.mock.calls[0][0]
      .serializedTransaction as Hex;
    const parsed = parseTransaction(broadcast);
    // viem omits `value` when it serializes 0n.
    expect(parsed.value ?? 0n).toBe(0n);
  });

  it("folds turboTopUpWei + its gas into the wallet popup, not the executeBatch value", async () => {
    const deps = makeDeps();
    const sendWallet = (deps.walletClient as unknown as ReturnType<typeof makeMockWalletClient>["client"]).sendTransaction;
    const maxFeePerGas = 30_000_000_000n;
    const turboTopUpWei = 4_000_000_000_000_000n; // ~0.004 ETH for Turbo credit
    // New stake is fully covered by the old refund (executeBatchValueWei = 0)
    // and the burner is empty, so the ONLY reason for a popup is funding the
    // burner's later Turbo top-up (resumeUpload's fresh-top-up sub-case).
    const newCreateArgs = { ...SAMPLE_CREATE_ARGS, stakedWei: 30_000n };

    await relistWithDifferentStake(
      {
        oldListingIdx: 11n,
        oldStakedWei: 50_000n,
        newCreateArgs,
        burnerBalanceWei: 0n,
        maxFeePerGas,
        turboTopUpWei,
      },
      deps,
    );

    expect(sendWallet).toHaveBeenCalledTimes(1);
    const popupValue = sendWallet.mock.calls[0][0].value as bigint;
    const topUpGasCeiling = maxFeePerGas * RELIST_TURBO_TOPUP_GAS_LIMIT;
    // Popup forwards at least turboTopUpWei + the top-up gas so the burner can
    // self-fund the Turbo top-up after the batch.
    expect(popupValue).toBeGreaterThanOrEqual(turboTopUpWei + topUpGasCeiling);

    // The Turbo wei must stay on the burner — it is NOT added to the inner
    // executeBatch msg.value (which only covers the stake shortfall, 0n here).
    const broadcast = (deps.publicClient as unknown as ReturnType<typeof makeMockPublicClient>["client"]).sendRawTransaction.mock.calls[0][0]
      .serializedTransaction as Hex;
    const parsed = parseTransaction(broadcast);
    expect(parsed.value ?? 0n).toBe(0n);
  });
});
