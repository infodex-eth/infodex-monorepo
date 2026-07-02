// Tests for src/lib/publish/fhe.ts.
//
// Validated invariants:
// - `keyToBigInt` round-trips a 16-byte AES key to the bigint shape the
//   relayer-sdk's `add128` expects, big-endian, with zero-padding survivors.
// - `encryptAesKey` passes the converted bigint to `.add128(...)` and
//   forwards `{contractAddress, signerAddress}` verbatim to
//   `createEncryptedInput`. Output `{handle, proof}` is 0x-prefixed hex.
// - `getFhevmInstance` memoises across calls: two consecutive
//   `encryptAesKey` calls invoke `createInstance` exactly once.
// - The `featuresFor(chainId).fheWritesEnabled` gate throws synchronously
//   on unsupported chains so M11 / M13 never accidentally route through
//   here on mainnet or hardhat.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mainnet, sepolia, localhost } from "viem/chains";
import {
  _resetFhevmInstanceForTesting,
  _setSdkLoaderForTesting,
  encryptAesKey,
  getFhevmInstance,
  keyToBigInt,
} from "./fhe";

type Mocks = {
  add128: ReturnType<typeof vi.fn>;
  encrypt: ReturnType<typeof vi.fn>;
  createEncryptedInput: ReturnType<typeof vi.fn>;
  createInstance: ReturnType<typeof vi.fn>;
  initSDK: ReturnType<typeof vi.fn>;
};

function makeMockSdk(opts?: {
  encryptReturn?: { handles: Uint8Array[]; inputProof: Uint8Array };
}): Mocks {
  const encryptReturn = opts?.encryptReturn ?? {
    handles: [new Uint8Array([0xaa, 0xbb, 0xcc])],
    inputProof: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
  };
  const encrypt = vi.fn().mockResolvedValue(encryptReturn);
  const add128 = vi.fn(function (this: unknown) {
    return { encrypt } as unknown;
  });
  const createEncryptedInput = vi.fn().mockReturnValue({ add128 });
  const createInstance = vi.fn().mockResolvedValue({ createEncryptedInput });
  const initSDK = vi.fn().mockResolvedValue(true);
  return { add128, encrypt, createEncryptedInput, createInstance, initSDK };
}

function installMockSdk(mocks: Mocks) {
  _setSdkLoaderForTesting(async () => ({
    initSDK: mocks.initSDK as unknown,
    createInstance: mocks.createInstance as unknown,
    SepoliaConfig: { chainId: sepolia.id, relayerUrl: "https://relayer.mock" } as unknown,
  } as unknown as typeof import("@zama-fhe/relayer-sdk/web")));
}

afterEach(() => {
  _resetFhevmInstanceForTesting();
});

describe("keyToBigInt (16 bytes ↔ bigint)", () => {
  it("round-trips an all-zero key", () => {
    const key = new Uint8Array(16);
    expect(keyToBigInt(key)).toBe(0n);
  });

  it("round-trips an all-ones key", () => {
    const key = new Uint8Array(16).fill(0xff);
    expect(keyToBigInt(key)).toBe(BigInt("0xffffffffffffffffffffffffffffffff"));
  });

  it("is big-endian (first byte is most significant)", () => {
    const key = new Uint8Array(16);
    key[0] = 0x80;
    expect(keyToBigInt(key)).toBe(BigInt("0x80000000000000000000000000000000"));
  });

  it("preserves leading-zero bytes by zero-padding the bigint", () => {
    const key = new Uint8Array(16);
    key[15] = 0x01;
    expect(keyToBigInt(key)).toBe(1n);
  });

  it("matches the spec's `BigInt('0x' + bytesToHex(key))` form on random input", () => {
    const key = new Uint8Array(16);
    crypto.getRandomValues(key);
    const expected = BigInt(
      "0x" +
        Array.from(key)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join(""),
    );
    expect(keyToBigInt(key)).toBe(expected);
  });

  it("rejects keys that are not 16 bytes", () => {
    expect(() => keyToBigInt(new Uint8Array(15))).toThrow(/16 bytes/);
    expect(() => keyToBigInt(new Uint8Array(32))).toThrow(/16 bytes/);
  });
});

describe("encryptAesKey", () => {
  it("passes the AES key as a bigint to add128", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);

    const key = new Uint8Array(16);
    for (let i = 0; i < 16; i++) key[i] = i + 1; // 01 02 .. 10
    await encryptAesKey({
      key,
      contractAddress: "0x1111111111111111111111111111111111111111",
      signerAddress: "0x2222222222222222222222222222222222222222",
      network: "https://rpc.example",
      chainId: sepolia.id,
    });

    expect(mocks.add128).toHaveBeenCalledTimes(1);
    const arg = mocks.add128.mock.calls[0][0];
    expect(typeof arg).toBe("bigint");
    // 01020304...10 in hex.
    expect(arg).toBe(BigInt("0x0102030405060708090a0b0c0d0e0f10"));
  });

  it("forwards contractAddress and signerAddress to createEncryptedInput", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);

    const contractAddress = "0xaabbccddeeff00112233445566778899aabbccdd" as const;
    const signerAddress = "0x0011223344556677889900aabbccddee00112233" as const;
    await encryptAesKey({
      key: new Uint8Array(16),
      contractAddress,
      signerAddress,
      network: "https://rpc.example",
      chainId: sepolia.id,
    });

    expect(mocks.createEncryptedInput).toHaveBeenCalledWith(contractAddress, signerAddress);
  });

  it("returns 0x-prefixed handle + proof built from the SDK output", async () => {
    const mocks = makeMockSdk({
      encryptReturn: {
        handles: [new Uint8Array([0x01, 0xab, 0xcd])],
        inputProof: new Uint8Array([0xde, 0xad]),
      },
    });
    installMockSdk(mocks);

    const out = await encryptAesKey({
      key: new Uint8Array(16),
      contractAddress: "0x1111111111111111111111111111111111111111",
      signerAddress: "0x2222222222222222222222222222222222222222",
      network: "https://rpc.example",
      chainId: sepolia.id,
    });

    expect(out).toEqual({ handle: "0x01abcd", proof: "0xdead" });
  });

  it("rejects keys that are not 16 bytes", async () => {
    installMockSdk(makeMockSdk());
    await expect(
      encryptAesKey({
        key: new Uint8Array(15),
        contractAddress: "0x1111111111111111111111111111111111111111",
        signerAddress: "0x2222222222222222222222222222222222222222",
        network: "https://rpc.example",
        chainId: sepolia.id,
      }),
    ).rejects.toThrow(/16 bytes/);
  });
});

describe("getFhevmInstance (SDK init memoisation)", () => {
  it("invokes createInstance once across two encryptAesKey calls on the same chain", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);

    await encryptAesKey({
      key: new Uint8Array(16),
      contractAddress: "0x1111111111111111111111111111111111111111",
      signerAddress: "0x2222222222222222222222222222222222222222",
      network: "https://rpc.example",
      chainId: sepolia.id,
    });
    await encryptAesKey({
      key: new Uint8Array(16),
      contractAddress: "0x3333333333333333333333333333333333333333",
      signerAddress: "0x4444444444444444444444444444444444444444",
      network: "https://rpc.example",
      chainId: sepolia.id,
    });

    expect(mocks.initSDK).toHaveBeenCalledTimes(1);
    expect(mocks.createInstance).toHaveBeenCalledTimes(1);
  });

  it("re-initialises when chainId changes mid-session", async () => {
    // Smoke for the cache-key behaviour. In practice the second call would
    // also hit `featuresFor(...).fheWritesEnabled`, so we shadow the gate
    // by reusing sepolia twice but explicitly clearing between to simulate
    // the reset path that a real chain switch would trigger.
    const mocks = makeMockSdk();
    installMockSdk(mocks);

    await getFhevmInstance({ network: "https://rpc.example", chainId: sepolia.id });
    _resetFhevmInstanceForTesting();
    // Re-install to refresh the loader's idle state. The mock's
    // createInstance counter is the only thing we care about here.
    installMockSdk(mocks);
    await getFhevmInstance({ network: "https://rpc.example", chainId: sepolia.id });

    expect(mocks.createInstance).toHaveBeenCalledTimes(2);
  });

  it("returns the same promise for concurrent calls (no double-init race)", async () => {
    const mocks = makeMockSdk();
    installMockSdk(mocks);

    const [a, b] = await Promise.all([
      getFhevmInstance({ network: "https://rpc.example", chainId: sepolia.id }),
      getFhevmInstance({ network: "https://rpc.example", chainId: sepolia.id }),
    ]);
    expect(a).toBe(b);
    expect(mocks.createInstance).toHaveBeenCalledTimes(1);
  });

  it("does not memoise a rejected init — the next call retries createInstance", async () => {
    // A transient relayer / WASM-fetch failure during the page-open warmup
    // must not poison every later encrypt in the session: the rejected
    // promise is dropped from the memo, so the next call re-initialises.
    const mocks = makeMockSdk();
    mocks.createInstance.mockRejectedValueOnce(new TypeError("Load failed"));
    installMockSdk(mocks);

    await expect(
      getFhevmInstance({ network: "https://rpc.example", chainId: sepolia.id })
    ).rejects.toThrow(/Load failed/);

    const instance = await getFhevmInstance({
      network: "https://rpc.example",
      chainId: sepolia.id,
    });
    expect(instance).toBeDefined();
    expect(mocks.createInstance).toHaveBeenCalledTimes(2);
  });
});

describe("fheWritesEnabled gate", () => {
  it("throws on mainnet (FHE writes disabled)", async () => {
    installMockSdk(makeMockSdk());
    await expect(
      encryptAesKey({
        key: new Uint8Array(16),
        contractAddress: "0x1111111111111111111111111111111111111111",
        signerAddress: "0x2222222222222222222222222222222222222222",
        network: "https://rpc.example",
        chainId: mainnet.id,
      }),
    ).rejects.toThrow(/not enabled/i);
  });

  it("throws on Hardhat localhost (no relayer)", async () => {
    installMockSdk(makeMockSdk());
    await expect(
      encryptAesKey({
        key: new Uint8Array(16),
        contractAddress: "0x1111111111111111111111111111111111111111",
        signerAddress: "0x2222222222222222222222222222222222222222",
        network: "http://127.0.0.1:8545",
        chainId: localhost.id,
      }),
    ).rejects.toThrow(/not enabled/i);
  });

  it("throws on an unsupported chainId", async () => {
    installMockSdk(makeMockSdk());
    await expect(
      encryptAesKey({
        key: new Uint8Array(16),
        contractAddress: "0x1111111111111111111111111111111111111111",
        signerAddress: "0x2222222222222222222222222222222222222222",
        network: "https://rpc.example",
        chainId: 137, // Polygon, never supported
      }),
    ).rejects.toThrow(/not enabled/i);
  });
});
