import { describe, expect, it, vi } from "vitest";
import { BaseError, ContractFunctionRevertedError } from "viem";
import type { Chain, PublicClient, WalletClient } from "viem";

import {
  GAS_ESTIMATE_BUFFER_FHE_NUM,
  preflightWrite,
  type PreflightWriteArgs,
} from "./preflight-write";

const ADDRESS = "0x00000000000000000000000000000000000000aa" as const;
const WALLET = "0xdeadbeef00000000000000000000000000000000" as const;

/** A viem-shaped decoded revert: `ContractFunctionRevertedError` nested under a
 *  `BaseError` cause chain, exactly how simulate/estimate surface a revert. */
function revertError(): BaseError {
  const reverted = new ContractFunctionRevertedError({
    abi: [],
    functionName: "raiseDispute",
    message: "custom error AppealWindowClosed()",
  });
  return new BaseError("execution reverted", { cause: reverted });
}

function makeDeps(overrides?: {
  simulate?: ReturnType<typeof vi.fn>;
  estimate?: ReturnType<typeof vi.fn>;
}) {
  const writeContract = vi.fn(async () => "0xhash");
  const simulateContract = overrides?.simulate ?? vi.fn(async () => ({}));
  const estimateContractGas = overrides?.estimate ?? vi.fn(async () => 100_000n);
  const deps = {
    walletClient: { writeContract } as unknown as WalletClient,
    walletAddr: WALLET,
    walletChain: { id: 11155111 } as unknown as Chain,
    publicClient: { simulateContract, estimateContractGas } as unknown as PublicClient,
  };
  return { deps, writeContract, simulateContract, estimateContractGas };
}

function makeArgs(overrides?: Partial<PreflightWriteArgs>): PreflightWriteArgs {
  return {
    address: ADDRESS,
    abi: [],
    functionName: "raiseDispute",
    args: [1n],
    value: 5n,
    gasFallback: 300_000n,
    ...overrides,
  };
}

const writeParams = (writeContract: ReturnType<typeof vi.fn>) =>
  writeContract.mock.calls[0][0] as { gas: bigint; value?: bigint; account: string };

describe("preflightWrite — simulate + buffered gas on our rpc", () => {
  it("happy path: sends the estimate × 120% as explicit gas", async () => {
    const { deps, writeContract, simulateContract } = makeDeps();

    await preflightWrite(makeArgs(), deps);

    // simulate ran with the same base (account + value included).
    expect(simulateContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "raiseDispute", account: WALLET, value: 5n })
    );
    const sent = writeParams(writeContract);
    expect(sent.gas).toBe(120_000n); // 100_000 × 12 / 10
    expect(sent.value).toBe(5n);
  });

  it("FHE buffer: gasBufferNum 14n → 140%", async () => {
    const { deps, writeContract } = makeDeps();

    await preflightWrite(makeArgs({ gasBufferNum: GAS_ESTIMATE_BUFFER_FHE_NUM }), deps);

    expect(writeParams(writeContract).gas).toBe(140_000n);
  });

  it("estimate transport fault degrades to the flat ceiling (popup still opens)", async () => {
    const estimate = vi.fn(async () => {
      throw new Error("429 too many requests");
    });
    const { deps, writeContract } = makeDeps({ estimate });

    await preflightWrite(makeArgs(), deps);

    expect(writeParams(writeContract).gas).toBe(300_000n);
  });

  it("simulate transport fault does NOT block the write (our rpc must never gate a legit tx)", async () => {
    const simulate = vi.fn(async () => {
      throw new Error("fetch failed");
    });
    const { deps, writeContract } = makeDeps({ simulate });

    await preflightWrite(makeArgs(), deps);

    expect(writeContract).toHaveBeenCalledTimes(1);
  });

  it("simulate revert rethrows BEFORE the wallet popup (writeContract never called)", async () => {
    const simulate = vi.fn(async () => {
      throw revertError();
    });
    const { deps, writeContract } = makeDeps({ simulate });

    await expect(preflightWrite(makeArgs(), deps)).rejects.toThrow(/execution reverted/);
    expect(writeContract).not.toHaveBeenCalled();
  });

  it("estimate revert (state changed between simulate and estimate) also rethrows", async () => {
    const estimate = vi.fn(async () => {
      throw revertError();
    });
    const { deps, writeContract } = makeDeps({ estimate });

    await expect(preflightWrite(makeArgs(), deps)).rejects.toThrow(/execution reverted/);
    expect(writeContract).not.toHaveBeenCalled();
  });

  it("clamps a degenerate low estimate up to the flat ceiling", async () => {
    const estimate = vi.fn(async () => 10_000n); // ×1.2 = 12k < 300k/4
    const { deps, writeContract } = makeDeps({ estimate });

    await preflightWrite(makeArgs(), deps);

    expect(writeParams(writeContract).gas).toBe(300_000n);
  });
});
