import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicClient, WalletClient } from "viem";

// Mock the worker-dispatched `publicDecrypt` wrapper so finalize gets a canned
// tally without spawning the FHE worker (happy-dom's Worker is non-functional)
// or loading the multi-MB relayer SDK. Spread the real module so
// `assertFheWritesEnabled` (the Sepolia gate the helper calls first) stays
// intact. `vi.hoisted` lets the hoisted `vi.mock` factory reference the mock
// the test also asserts on.
const { publicDecryptMock } = vi.hoisted(() => {
  return { publicDecryptMock: vi.fn() };
});
vi.mock("@/lib/publish/fhe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/publish/fhe")>();
  return { ...actual, publicDecrypt: publicDecryptMock };
});

import { finalizeCourtRound } from "./finalize";
import type { PurchaseWriteDeps } from "./buy";

const SEPOLIA = 11155111;
const ADMIN = "0xa11ce00000000000000000000000000000000a01" as const;
const AI1 = "0xa11ce00000000000000000000000000000000a02" as const;
const AI2 = "0xa11ce00000000000000000000000000000000a03" as const;
const H_ADMIN = "0x01".padEnd(66, "0"); // distinct ballot handles, {admin, ai1, ai2}
const H_AI1 = "0x02".padEnd(66, "0");
const H_AI2 = "0x03".padEnd(66, "0");
const CLEAR = "0xc1ea4"; // publicDecrypt → finalize cleartexts
const PROOF = "0x9200f"; // publicDecrypt → finalize decryptionProof

function makeDeps() {
  const writeContract = vi.fn(async () => "0xhash");
  const waitForTransactionReceipt = vi.fn(async () => ({ logs: [] }));
  // `preflightWrite` now simulates + estimates on the publicClient before every
  // write; benign stubs keep the write path identical for these tests.
  const simulateContract = vi.fn(async () => ({}));
  const estimateContractGas = vi.fn(async () => 500_000n);
  const readContract = vi.fn(async (p: { functionName: string; args?: readonly unknown[] }) => {
    switch (p.functionName) {
      case "admin":
        return ADMIN;
      case "ai1":
        return AI1;
      case "ai2":
        return AI2;
      case "ballotOf": {
        const juror = p.args?.[2];
        if (juror === ADMIN) return H_ADMIN;
        if (juror === AI1) return H_AI1;
        if (juror === AI2) return H_AI2;
        throw new Error(`ballotOf: unexpected juror ${String(juror)}`);
      }
      default:
        throw new Error(`unexpected read ${p.functionName}`);
    }
  });
  const deps = {
    walletClient: { writeContract } as unknown as WalletClient,
    walletAddr: "0xdeadbeef00000000000000000000000000000000",
    walletChain: { id: SEPOLIA } as never,
    publicClient: {
      readContract,
      waitForTransactionReceipt,
      simulateContract,
      estimateContractGas,
    } as unknown as PublicClient,
    chainId: SEPOLIA,
  } as unknown as PurchaseWriteDeps;
  return { deps, writeContract, readContract, waitForTransactionReceipt };
}

const fnNames = (writeContract: ReturnType<typeof vi.fn>) =>
  writeContract.mock.calls.map((c) => (c[0] as { functionName: string }).functionName);
const argsOf = (writeContract: ReturnType<typeof vi.fn>, i: number) =>
  (writeContract.mock.calls[i][0] as { args: unknown[] }).args;

describe("finalizeCourtRound — party-driven court finalize (M2 port)", () => {
  beforeEach(() => {
    publicDecryptMock.mockReset();
    publicDecryptMock.mockResolvedValue({ abiEncodedClearValues: CLEAR, decryptionProof: PROOF });
  });

  it("not-all-voted: requestFinalize closes the round, then finalize with the decrypted tally", async () => {
    const { deps, writeContract } = makeDeps();

    await finalizeCourtRound({ disputeId: 7n, round: 0, allVoted: false }, deps);

    expect(fnNames(writeContract)).toEqual(["requestFinalize", "finalize"]);
    expect(argsOf(writeContract, 0)).toEqual([7n]); // requestFinalize(disputeId)
    // publicDecrypt receives the three ballot handles in {admin, ai1, ai2} order,
    // plus the worker-safe RPC string + chainId the wrapper dispatches with.
    expect(publicDecryptMock).toHaveBeenCalledWith({
      handles: [H_ADMIN, H_AI1, H_AI2],
      network: expect.any(String),
      chainId: SEPOLIA,
    });
    // finalize forwards the decrypted cleartexts + proof.
    expect(argsOf(writeContract, 1)).toEqual([7n, CLEAR, PROOF]);
  });

  it("retry-safe: a reverting requestFinalize (already requested) still proceeds to finalize (M-LOCK2)", async () => {
    const { deps, writeContract } = makeDeps();
    // Simulate a manual retry after a relayer outage: the round was already
    // marked decryptable by the prior attempt, so this requestFinalize reverts;
    // finalize must still run with the freshly-decrypted tally.
    (writeContract as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error("execution reverted: AlreadyDecryptable"))
      .mockResolvedValue("0xhash");

    const res = await finalizeCourtRound({ disputeId: 7n, round: 0, allVoted: false }, deps);

    expect(fnNames(writeContract)).toEqual(["requestFinalize", "finalize"]);
    expect(publicDecryptMock).toHaveBeenCalledWith(
      expect.objectContaining({ handles: [H_ADMIN, H_AI1, H_AI2] })
    );
    expect(argsOf(writeContract, 1)).toEqual([7n, CLEAR, PROOF]);
    expect(res.round).toBe(0);
  });

  it("all-voted: skips requestFinalize and finalizes directly", async () => {
    const { deps, writeContract } = makeDeps();

    await finalizeCourtRound({ disputeId: 9n, round: 1, allVoted: true }, deps);

    expect(fnNames(writeContract)).toEqual(["finalize"]);
    expect(argsOf(writeContract, 0)).toEqual([9n, CLEAR, PROOF]);
    expect(publicDecryptMock).toHaveBeenCalledWith(
      expect.objectContaining({ handles: [H_ADMIN, H_AI1, H_AI2] })
    );
  });

  it("reads each juror's ballot for the given round (ballotOf args)", async () => {
    const { deps, readContract } = makeDeps();

    await finalizeCourtRound({ disputeId: 7n, round: 2, allVoted: true }, deps);

    const ballotCalls = readContract.mock.calls
      .map((c) => c[0] as { functionName: string; args?: unknown[] })
      .filter((p) => p.functionName === "ballotOf");
    expect(ballotCalls.map((p) => p.args)).toEqual([
      [7n, 2, ADMIN],
      [7n, 2, AI1],
      [7n, 2, AI2],
    ]);
  });

  it("throws on a non-Sepolia chain before any write (FHE-writes gate)", async () => {
    const { deps, writeContract } = makeDeps();

    await expect(
      finalizeCourtRound({ disputeId: 1n, round: 0, allVoted: true }, { ...deps, chainId: 1 })
    ).rejects.toThrow(/FHE writes/i);
    expect(writeContract).not.toHaveBeenCalled();
  });
});
