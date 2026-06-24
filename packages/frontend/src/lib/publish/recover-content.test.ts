// Tests for src/lib/publish/recover-content.ts.
//
// recoverPrivateFile chains userDecrypt (mocked SDK) → fetchPrivateEnc
// (stubbed fetch) → decryptPrivate (real WebCrypto). We build a genuine
// AES-128-GCM blob so the round-trip and the GCM tamper-rejection are
// exercised end-to-end.

import { afterEach, describe, expect, it, vi } from "vitest";
import { sepolia } from "viem/chains";
import { encryptPrivate } from "./aes";
import { prependFileHeader } from "./file-metadata";
import { _resetFhevmInstanceForTesting, _setSdkLoaderForTesting, keyToBigInt } from "./fhe";
import { recoverPrivateFile, type RecoverPrivatePhase } from "./recover-content";

const KEY_CT = ("0x" + "11".repeat(32)) as `0x${string}`;
const MANIFEST = ("0x" + "22".repeat(32)) as `0x${string}`;
const WALLET = "0x2222222222222222222222222222222222222222" as const;

function installMockSdk(keyBigInt: bigint) {
  const userDecryptFn = vi.fn().mockResolvedValue({ [KEY_CT]: keyBigInt });
  const createInstance = vi.fn().mockResolvedValue({
    generateKeypair: vi.fn().mockReturnValue({ publicKey: "p", privateKey: "s" }),
    createEIP712: vi.fn().mockReturnValue({
      types: { UserDecryptRequestVerification: [] },
      primaryType: "UserDecryptRequestVerification",
      domain: {},
      message: {},
    }),
    userDecrypt: userDecryptFn,
    createEncryptedInput: vi.fn(),
  });
  _setSdkLoaderForTesting(
    async () =>
      ({
        initSDK: vi.fn().mockResolvedValue(true) as unknown,
        createInstance: createInstance as unknown,
        SepoliaConfig: {} as unknown,
      }) as unknown as typeof import("@zama-fhe/relayer-sdk/web"),
  );
  return { userDecryptFn };
}

function stubFetchReturning(bytes: Uint8Array) {
  const res = {
    ok: true,
    status: 200,
    arrayBuffer: async () => bytes.slice().buffer,
  } as unknown as Response;
  const fetchMock = vi.fn().mockResolvedValue(res);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  _resetFhevmInstanceForTesting();
  vi.unstubAllGlobals();
});

describe("recoverPrivateFile", () => {
  it("recovers the original plaintext and reports phases in order", async () => {
    const key = new Uint8Array(16);
    for (let i = 0; i < 16; i++) key[i] = i + 1;
    const iv = new Uint8Array(12).fill(7);
    const plaintext = new TextEncoder().encode("secret payload");
    const blob = await encryptPrivate({ key, iv, plaintext });

    installMockSdk(keyToBigInt(key));
    const fetchMock = stubFetchReturning(blob);
    const signTypedData = vi.fn().mockResolvedValue("0xabcd" as `0x${string}`);
    const phases: RecoverPrivatePhase[] = [];

    const out = await recoverPrivateFile({
      keyCt: KEY_CT,
      manifestId: MANIFEST,
      walletAddr: WALLET,
      signTypedData,
      chainId: sepolia.id,
      onPhase: (p) => phases.push(p),
    });

    expect(new TextDecoder().decode(out.bytes)).toBe("secret payload");
    // No metadata header in this legacy-shaped blob → no recovered name/type.
    expect(out.fileName).toBeUndefined();
    expect(out.contentType).toBeUndefined();
    expect(phases).toEqual(["awaiting-signature", "fetching", "decrypting"]);
    expect(signTypedData).toHaveBeenCalledTimes(1);
    // fetchPrivateEnc races the settled (arweave.net manifest-path) and instant
    // (turbo-gateway.com serve-by-id) strategies. The stub serves `/private.enc`
    // directly, so the settled path wins.
    expect(fetchMock).toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/private.enc"))).toBe(true);
  });

  it("strips the metadata header and returns the original name + MIME (M25.1)", async () => {
    const key = new Uint8Array(16);
    for (let i = 0; i < 16; i++) key[i] = i + 1;
    const iv = new Uint8Array(12).fill(7);
    const fileBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]); // PNG-ish bytes
    const plaintext = prependFileHeader("holiday.png", "image/png", fileBytes);
    const blob = await encryptPrivate({ key, iv, plaintext });

    installMockSdk(keyToBigInt(key));
    stubFetchReturning(blob);
    const signTypedData = vi.fn().mockResolvedValue("0xabcd" as `0x${string}`);

    const out = await recoverPrivateFile({
      keyCt: KEY_CT,
      manifestId: MANIFEST,
      walletAddr: WALLET,
      signTypedData,
      chainId: sepolia.id,
    });

    expect(out.fileName).toBe("holiday.png");
    expect(out.contentType).toBe("image/png");
    expect(Array.from(out.bytes)).toEqual(Array.from(fileBytes)); // header stripped
  });

  it("rejects when the downloaded blob fails its GCM integrity check", async () => {
    const key = new Uint8Array(16).fill(0xab);
    const iv = new Uint8Array(12).fill(3);
    const plaintext = new TextEncoder().encode("tamper me");
    const blob = await encryptPrivate({ key, iv, plaintext });
    blob[blob.length - 1] ^= 0xff; // corrupt the GCM tag

    installMockSdk(keyToBigInt(key));
    stubFetchReturning(blob);
    const signTypedData = vi.fn().mockResolvedValue("0xabcd" as `0x${string}`);

    await expect(
      recoverPrivateFile({
        keyCt: KEY_CT,
        manifestId: MANIFEST,
        walletAddr: WALLET,
        signTypedData,
        chainId: sepolia.id,
      }),
    ).rejects.toThrow();
  });
});
