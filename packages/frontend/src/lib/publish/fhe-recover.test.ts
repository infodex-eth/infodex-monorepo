// Tests for src/lib/publish/fhe-recover.ts.
//
// The relayer-sdk docs do not pin which `ClearValueType` variant a
// euint128 handle decrypts to (the SDK's runtime can return either a
// bigint or a 0x-prefixed hex string). `decryptResultToKey16` must
// handle both and zero-pad to 16 bytes. The full `userDecrypt` path
// is exercised against an injected mock SDK so we can pin the
// signTypedData round-trip, the SDK's argument shape, and the
// result-keying fallback without touching the relayer.

import { afterEach, describe, expect, it, vi } from "vitest";
import { sepolia } from "viem/chains";
import { AES_KEY_BYTES } from "./aes";
import {
  _resetFhevmInstanceForTesting,
  _setSdkLoaderForTesting,
} from "./fhe";
import { decryptResultToKey16, userDecrypt } from "./fhe-recover";

afterEach(() => {
  _resetFhevmInstanceForTesting();
});

describe("decryptResultToKey16 — bigint variant", () => {
  it("zero bigint → 16 zero bytes", () => {
    expect(decryptResultToKey16(0n)).toEqual(new Uint8Array(16));
  });

  it("0x01 bigint → 15 zero bytes then 0x01 (big-endian)", () => {
    const out = decryptResultToKey16(1n);
    expect(out.length).toBe(AES_KEY_BYTES);
    expect(out[15]).toBe(0x01);
    for (let i = 0; i < 15; i++) expect(out[i]).toBe(0x00);
  });

  it("0x80 (high bit) bigint → 0x80 in the most-significant byte", () => {
    const out = decryptResultToKey16(BigInt("0x80000000000000000000000000000000"));
    expect(out[0]).toBe(0x80);
    for (let i = 1; i < 16; i++) expect(out[i]).toBe(0x00);
  });

  it("max 128-bit value round-trips to 16 0xff bytes", () => {
    const out = decryptResultToKey16(BigInt("0xffffffffffffffffffffffffffffffff"));
    expect(out).toEqual(new Uint8Array(16).fill(0xff));
  });

  it("inverse of keyToBigInt for a random 16-byte key", async () => {
    const { keyToBigInt } = await import("./fhe");
    const key = new Uint8Array(16);
    crypto.getRandomValues(key);
    const recovered = decryptResultToKey16(keyToBigInt(key));
    expect(recovered).toEqual(key);
  });

  it("rejects bigint that overflows 16 bytes", () => {
    expect(() => decryptResultToKey16(BigInt("0x1" + "00".repeat(16)))).toThrow(/exceeds/);
  });

  it("rejects negative bigint", () => {
    expect(() => decryptResultToKey16(-1n)).toThrow(/negative/);
  });
});

describe("decryptResultToKey16 — hex string variant", () => {
  it("0x-prefixed full-length hex round-trips", () => {
    const out = decryptResultToKey16("0x0102030405060708090a0b0c0d0e0f10");
    expect(out).toEqual(
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
    );
  });

  it("un-prefixed hex string is also accepted", () => {
    const out = decryptResultToKey16("0102030405060708090a0b0c0d0e0f10");
    expect(out).toEqual(
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
    );
  });

  it("zero-pads short hex on the left", () => {
    const out = decryptResultToKey16("0x01");
    expect(out.length).toBe(16);
    expect(out[15]).toBe(0x01);
    for (let i = 0; i < 15; i++) expect(out[i]).toBe(0x00);
  });

  it("odd-length hex is zero-padded to even before parsing", () => {
    // "0x1" → "01" → 1 (one byte) → padded left to 16 bytes.
    const out = decryptResultToKey16("0x1");
    expect(out.length).toBe(16);
    expect(out[15]).toBe(0x01);
  });

  it("uppercase hex is normalised", () => {
    const out = decryptResultToKey16("0xABCD");
    expect(out[14]).toBe(0xab);
    expect(out[15]).toBe(0xcd);
  });

  it("rejects non-hex characters", () => {
    expect(() => decryptResultToKey16("0xzz")).toThrow(/non-hex/);
  });

  it("rejects hex string that overflows 16 bytes", () => {
    expect(() => decryptResultToKey16("0x" + "ff".repeat(17))).toThrow(/exceeds/);
  });
});

describe("decryptResultToKey16 — unsupported types", () => {
  it("rejects boolean (ebool, not euint128)", () => {
    expect(() => decryptResultToKey16(true as unknown as bigint)).toThrow(/unsupported/);
    expect(() => decryptResultToKey16(false as unknown as bigint)).toThrow(/unsupported/);
  });
});

describe("userDecrypt — full flow with mocked SDK", () => {
  function makeMocks(opts: { resultValue: bigint | `0x${string}` | boolean; resultKey?: string }) {
    const generateKeypair = vi.fn().mockReturnValue({
      publicKey: "pubkey-hex",
      privateKey: "privkey-hex",
    });
    const eip712Types = {
      EIP712Domain: [{ name: "name", type: "string" }],
      UserDecryptRequestVerification: [
        { name: "publicKey", type: "bytes" },
        { name: "contractAddresses", type: "address[]" },
        { name: "startTimestamp", type: "uint256" },
        { name: "durationDays", type: "uint256" },
        { name: "extraData", type: "bytes" },
      ],
    };
    const eip712Domain = { name: "Decryption", version: "1", chainId: sepolia.id, verifyingContract: "0xdec" };
    const createEIP712 = vi.fn().mockReturnValue({
      types: eip712Types,
      primaryType: "UserDecryptRequestVerification",
      domain: eip712Domain,
      message: {
        publicKey: "pubkey-hex",
        contractAddresses: ["0xabc"],
        startTimestamp: "0",
        durationDays: "7",
        extraData: "0x",
      },
    });

    const userDecryptResults: Record<string, bigint | boolean | `0x${string}`> = {};
    const resultKey =
      opts.resultKey ?? "0x00000000000000000000000000000000000000000000000000000000000000ab";
    userDecryptResults[resultKey] = opts.resultValue;
    const userDecryptFn = vi.fn().mockResolvedValue(userDecryptResults);

    const createInstance = vi.fn().mockResolvedValue({
      generateKeypair,
      createEIP712,
      userDecrypt: userDecryptFn,
      // Stubs needed only because the SDK type is broad; not exercised here.
      createEncryptedInput: vi.fn(),
    });
    const initSDK = vi.fn().mockResolvedValue(true);
    _setSdkLoaderForTesting(async () => ({
      initSDK: initSDK as unknown,
      createInstance: createInstance as unknown,
      SepoliaConfig: { chainId: sepolia.id } as unknown,
    } as unknown as typeof import("@zama-fhe/relayer-sdk/web")));

    return { generateKeypair, createEIP712, userDecryptFn, createInstance, initSDK };
  }

  const HANDLE = "0x00000000000000000000000000000000000000000000000000000000000000ab";
  const CONTRACT = "0x1111111111111111111111111111111111111111";
  const WALLET = "0x2222222222222222222222222222222222222222";

  it("decrypts a bigint return into a 16-byte key", async () => {
    const mocks = makeMocks({ resultValue: BigInt("0x0102030405060708090a0b0c0d0e0f10") });
    const signTypedData = vi.fn().mockResolvedValue("0xabcd" as `0x${string}`);

    const out = await userDecrypt({
      handle: HANDLE,
      contractAddress: CONTRACT,
      wallet: WALLET,
      signTypedData,
      network: "https://rpc.example",
      chainId: sepolia.id,
    });

    expect(out).toEqual(
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
    );
    expect(mocks.generateKeypair).toHaveBeenCalledTimes(1);
    expect(mocks.createEIP712).toHaveBeenCalledWith(
      "pubkey-hex",
      [CONTRACT],
      expect.any(Number),
      7,
    );
  });

  it("decrypts a hex-string return into a 16-byte key", async () => {
    makeMocks({ resultValue: "0x0102030405060708090a0b0c0d0e0f10" });
    const signTypedData = vi.fn().mockResolvedValue("0xabcd" as `0x${string}`);

    const out = await userDecrypt({
      handle: HANDLE,
      contractAddress: CONTRACT,
      wallet: WALLET,
      signTypedData,
      network: "https://rpc.example",
      chainId: sepolia.id,
    });

    expect(out).toEqual(
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
    );
  });

  it("strips EIP712Domain from `types` before forwarding to signTypedData", async () => {
    makeMocks({ resultValue: 1n });
    const signTypedData = vi.fn().mockResolvedValue("0xabcd" as `0x${string}`);

    await userDecrypt({
      handle: HANDLE,
      contractAddress: CONTRACT,
      wallet: WALLET,
      signTypedData,
      network: "https://rpc.example",
      chainId: sepolia.id,
    });

    expect(signTypedData).toHaveBeenCalledTimes(1);
    const args = signTypedData.mock.calls[0][0];
    expect(args.account).toBe(WALLET);
    expect(args.types.EIP712Domain).toBeUndefined();
    expect(args.types.UserDecryptRequestVerification).toBeDefined();
    expect(args.primaryType).toBe("UserDecryptRequestVerification");
  });

  it("forwards the wallet signature, ephemeral keypair, and userAddress to SDK userDecrypt", async () => {
    const mocks = makeMocks({ resultValue: 0xabn });
    const signTypedData = vi.fn().mockResolvedValue("0xdeadbeef" as `0x${string}`);

    await userDecrypt({
      handle: HANDLE,
      contractAddress: CONTRACT,
      wallet: WALLET,
      signTypedData,
      network: "https://rpc.example",
      chainId: sepolia.id,
    });

    expect(mocks.userDecryptFn).toHaveBeenCalledTimes(1);
    const [handles, privKey, pubKey, sig, contracts, user, ts, days] =
      mocks.userDecryptFn.mock.calls[0];
    expect(handles).toEqual([{ handle: HANDLE, contractAddress: CONTRACT }]);
    expect(privKey).toBe("privkey-hex");
    expect(pubKey).toBe("pubkey-hex");
    expect(sig).toBe("0xdeadbeef");
    expect(contracts).toEqual([CONTRACT]);
    expect(user).toBe(WALLET);
    expect(typeof ts).toBe("number");
    expect(days).toBe(7);
  });

  it("falls back to the first result value when the handle key is not present verbatim", async () => {
    // Simulate the relayer keying by a normalised (lowercase) handle while
    // we submit a checksum-cased handle. The wrapper's fallback should pick
    // up the single result regardless of key casing.
    makeMocks({ resultValue: 0x42n, resultKey: "0xabcdef" });
    const signTypedData = vi.fn().mockResolvedValue("0xabcd" as `0x${string}`);

    const out = await userDecrypt({
      handle: HANDLE,
      contractAddress: CONTRACT,
      wallet: WALLET,
      signTypedData,
      network: "https://rpc.example",
      chainId: sepolia.id,
    });
    expect(out[15]).toBe(0x42);
  });

  it("propagates the SDK error if userDecrypt rejects (relayer outage)", async () => {
    makeMocks({ resultValue: 0n });
    // Override the userDecrypt mock with a rejecting one.
    _setSdkLoaderForTesting(async () => {
      const createInstance = vi.fn().mockResolvedValue({
        generateKeypair: vi.fn().mockReturnValue({ publicKey: "p", privateKey: "s" }),
        createEIP712: vi.fn().mockReturnValue({
          types: { UserDecryptRequestVerification: [] },
          primaryType: "UserDecryptRequestVerification",
          domain: {},
          message: {},
        }),
        userDecrypt: vi.fn().mockRejectedValue(new Error("relayer 503")),
        createEncryptedInput: vi.fn(),
      });
      return {
        initSDK: vi.fn().mockResolvedValue(true) as unknown,
        createInstance: createInstance as unknown,
        SepoliaConfig: {} as unknown,
      } as unknown as typeof import("@zama-fhe/relayer-sdk/web");
    });
    const signTypedData = vi.fn().mockResolvedValue("0xabcd" as `0x${string}`);

    await expect(
      userDecrypt({
        handle: HANDLE,
        contractAddress: CONTRACT,
        wallet: WALLET,
        signTypedData,
        network: "https://rpc.example",
        chainId: sepolia.id,
      }),
    ).rejects.toThrow(/relayer 503/);
  });
});
