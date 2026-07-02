// Tests for M15 cross-device brick recovery.
//
// `rebuildRecoveryBundle` runs the REAL arbundles signer + WebCrypto on a
// pinned burner key, so "same inputs → same bundle" is asserted at the byte
// level against a reference `buildSignedBundle` (the publish path). `./turbo`
// is mocked so `stageRecoveryUpload` can be driven without Turbo's hosted
// service; `./pending-uploads` runs for real against `fake-indexeddb` (same
// pattern as the M10/M11/M14 tests).

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { Blob as NodeBlob } from "node:buffer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Address, Hex } from "viem";

// happy-dom's Blob is not structured-cloneable by Node's structuredClone
// (fake-indexeddb uses it). Swap in the Node Blob for the test process.
globalThis.Blob = NodeBlob as unknown as typeof globalThis.Blob;

vi.mock("./turbo", () => ({
  getCost: vi.fn(),
  getBalance: vi.fn(),
  getTurboPaymentWallet: vi.fn(),
  buildTopUpTx: vi.fn(),
  wincToWei: vi.fn(),
}));

import * as turbo from "./turbo";
import { deriveBurner, type Burner } from "@/lib/burner";
import { encryptPrivate } from "./aes";
import { prependFileHeader } from "./file-metadata";
import { buildSignedBundle, type SignedBundle } from "./arweave-bundle";
import { _resetStoreForTesting, getById as getPendingUploadById } from "./pending-uploads";
import {
  formNumCopiesFromChain,
  rebuildRecoveryBundle,
  stageRecoveryUpload,
  RecoveryManifestMismatchError,
  type RebuildRecoveryBundleArgs,
} from "./recover-listing";

// Pinned 32-byte master → stable burner address + deterministic ANS-104
// signatures, so manifest ids are reproducible across runs.
const MASTER = new Uint8Array(32);
for (let i = 0; i < 32; i++) MASTER[i] = (i + 0x11) & 0xff;
const burner: Burner = deriveBurner(MASTER);

const TITLE = "Acme recovery guide";
const PRICE = 1999n;
const RELEASE: 0 | 1 | 2 = 2;
const FROZEN_KEY = new Uint8Array(16).fill(0xab);
const FROZEN_IV = new Uint8Array(12).fill(0xcd);
const FROZEN_IV_HEX = ("0x" + "cd".repeat(12)) as Hex;
const FHE_HANDLE = ("0x" + "11".repeat(32)) as Hex;
const PRIVATE_FILE = new TextEncoder().encode("the-original-private-payload-bytes");
const PUBLIC_MD = new TextEncoder().encode(
  "# Acme guide\n\nMarkdown body well over the 80-byte MIN_BINARY_SIZE so the item signs cleanly.\n",
);

const WALLET: Address = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PROXY: Address = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TURBO_HOSTED: Address = "0xcccccccccccccccccccccccccccccccccccccccc";
const CHAIN_ID = 11155111;

/** The publish-path bundle for given (copies, FORM numCopies). The reference
 *  recovery must reproduce this byte-for-byte. */
async function referenceBundle(fields: {
  copies: 0 | 1 | 2;
  numCopies: bigint;
}): Promise<SignedBundle> {
  const privateEnc = await encryptPrivate({ key: FROZEN_KEY, iv: FROZEN_IV, plaintext: PRIVATE_FILE });
  return buildSignedBundle({
    signer: burner.ethereumSigner,
    publicMd: PUBLIC_MD,
    privateEnc,
    metaEvidence: {
      title: TITLE,
      priceCentsUSD: PRICE,
      copies: fields.copies,
      releaseStrategy: RELEASE,
      numCopies: fields.numCopies,
      ivHex: FROZEN_IV_HEX,
      fheHandleHex: FHE_HANDLE,
    },
  });
}

function rebuildArgs(overrides: Partial<RebuildRecoveryBundleArgs> = {}): RebuildRecoveryBundleArgs {
  return {
    signer: burner.ethereumSigner,
    key: FROZEN_KEY,
    ivHex: FROZEN_IV_HEX,
    fheHandleHex: FHE_HANDLE,
    title: TITLE,
    priceCentsUSD: PRICE,
    copies: 1,
    releaseStrategy: RELEASE,
    numCopies: 100n,
    publicMd: PUBLIC_MD,
    privateFile: PRIVATE_FILE,
    expectedManifestId: ("0x" + "00".repeat(32)) as Hex,
    ...overrides,
  };
}

describe("rebuildRecoveryBundle", () => {
  it("reproduces a byte-identical bundle for matching inputs", async () => {
    const ref = await referenceBundle({ copies: 1, numCopies: 100n });
    const rebuilt = await rebuildRecoveryBundle(rebuildArgs({ expectedManifestId: ref.manifestId }));

    expect(rebuilt.manifestId).toBe(ref.manifestId);
    for (const k of ["publicMd", "privateEnc", "metaEvidence", "manifest"] as const) {
      expect(rebuilt[k].idHex).toBe(ref[k].idHex);
      expect(Array.from(rebuilt[k].signedBytes)).toEqual(Array.from(ref[k].signedBytes));
    }
  });

  it("reproduces a header-bearing bundle when the file name + MIME are re-supplied (M25.1)", async () => {
    // A post-M25.1 listing encrypted `header(name,type) ‖ file` as the plaintext.
    const privateEnc = await encryptPrivate({
      key: FROZEN_KEY,
      iv: FROZEN_IV,
      plaintext: prependFileHeader("guide.pdf", "application/pdf", PRIVATE_FILE),
    });
    const ref = await buildSignedBundle({
      signer: burner.ethereumSigner,
      publicMd: PUBLIC_MD,
      privateEnc,
      metaEvidence: {
        title: TITLE,
        priceCentsUSD: PRICE,
        copies: 1,
        releaseStrategy: RELEASE,
        numCopies: 100n,
        ivHex: FROZEN_IV_HEX,
        fheHandleHex: FHE_HANDLE,
      },
    });
    // Recovery re-supplies the RAW file plus its name/MIME — attempt 1 (with
    // header) must reproduce the on-chain manifest byte-for-byte.
    const rebuilt = await rebuildRecoveryBundle(
      rebuildArgs({
        expectedManifestId: ref.manifestId,
        fileName: "guide.pdf",
        contentType: "application/pdf",
      }),
    );
    expect(rebuilt.manifestId).toBe(ref.manifestId);
    expect(Array.from(rebuilt.privateEnc.signedBytes)).toEqual(
      Array.from(ref.privateEnc.signedBytes),
    );
  });

  it("falls back to the raw bytes for a legacy (headerless) listing even when a filename is supplied", async () => {
    // Legacy listing: plaintext was the raw file, no header. The publisher
    // re-picks a file that HAS a name → attempt 1 (with header) mismatches, the
    // raw-bytes fallback matches.
    const ref = await referenceBundle({ copies: 1, numCopies: 100n });
    const rebuilt = await rebuildRecoveryBundle(
      rebuildArgs({
        expectedManifestId: ref.manifestId,
        fileName: "legacy.bin",
        contentType: "application/octet-stream",
      }),
    );
    expect(rebuilt.manifestId).toBe(ref.manifestId);
  });

  it("throws RecoveryManifestMismatchError when expectedManifestId differs", async () => {
    await expect(
      rebuildRecoveryBundle(rebuildArgs({ expectedManifestId: ("0x" + "ef".repeat(32)) as Hex })),
    ).rejects.toBeInstanceOf(RecoveryManifestMismatchError);
  });

  it("throws when the re-supplied markdown doesn't reproduce the on-chain manifest", async () => {
    const ref = await referenceBundle({ copies: 1, numCopies: 100n });
    await expect(
      rebuildRecoveryBundle(
        rebuildArgs({
          expectedManifestId: ref.manifestId,
          publicMd: new TextEncoder().encode("# Tampered\n\nnot the original body content\n"),
        }),
      ),
    ).rejects.toBeInstanceOf(RecoveryManifestMismatchError);
  });

  it("throws when the re-supplied private file doesn't reproduce the manifest", async () => {
    const ref = await referenceBundle({ copies: 1, numCopies: 100n });
    await expect(
      rebuildRecoveryBundle(
        rebuildArgs({
          expectedManifestId: ref.manifestId,
          privateFile: new TextEncoder().encode("a different secret payload"),
        }),
      ),
    ).rejects.toBeInstanceOf(RecoveryManifestMismatchError);
  });
});

describe("formNumCopiesFromChain (inverse of the contract's One→1 normalization)", () => {
  it("One(0) → 0n even when the chain stored 1n", () => {
    expect(formNumCopiesFromChain(0, 1n)).toBe(0n);
  });

  it("Limited(1) → passthrough", () => {
    expect(formNumCopiesFromChain(1, 100n)).toBe(100n);
    expect(formNumCopiesFromChain(1, 1n)).toBe(1n);
  });

  it("Infinite(2) → 0n regardless of the chain value", () => {
    expect(formNumCopiesFromChain(2, 0n)).toBe(0n);
    expect(formNumCopiesFromChain(2, 7n)).toBe(0n);
  });
});

describe("single-copy recovery (determinism fact #2)", () => {
  it("reproduces the manifest from form numCopies=0n even though the chain stores 1n", async () => {
    // Original publish: Single (One) copy → metaEvidence numCopies = 0n.
    const ref = await referenceBundle({ copies: 0, numCopies: 0n });

    // Recovery reads on-chain copies=0 (One) + numCopies=1n (contract
    // normalized One→1). formNumCopiesFromChain inverts that back to 0n.
    const formNumCopies = formNumCopiesFromChain(0, 1n);
    expect(formNumCopies).toBe(0n);

    const rebuilt = await rebuildRecoveryBundle(
      rebuildArgs({ copies: 0, numCopies: formNumCopies, expectedManifestId: ref.manifestId }),
    );
    expect(rebuilt.manifestId).toBe(ref.manifestId);
  });

  it("feeding the RAW on-chain numCopies (1n) would NOT reproduce a single-copy manifest", async () => {
    // The negative that makes the inverse load-bearing: skip
    // formNumCopiesFromChain and the verify gate rejects it.
    const ref = await referenceBundle({ copies: 0, numCopies: 0n });
    await expect(
      rebuildRecoveryBundle(
        rebuildArgs({ copies: 0, numCopies: 1n, expectedManifestId: ref.manifestId }),
      ),
    ).rejects.toBeInstanceOf(RecoveryManifestMismatchError);
  });
});

describe("stageRecoveryUpload", () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    _resetStoreForTesting();
    vi.clearAllMocks();
    vi.mocked(turbo.getCost).mockResolvedValue({ winc: 1_000_000n });
    vi.mocked(turbo.getBalance).mockResolvedValue({ winc: 0n });
    vi.mocked(turbo.wincToWei).mockResolvedValue(42_000_000_000n);
    vi.mocked(turbo.getTurboPaymentWallet).mockResolvedValue({ ethereum: TURBO_HOSTED });
    vi.mocked(turbo.buildTopUpTx).mockReturnValue({
      to: TURBO_HOSTED,
      value: 42_000_000_000n,
      data: "0x6d656d6f" as Hex,
    });
  });

  it("writes a 'committed' row with four blobs and bigint top-up fields", async () => {
    const bundle = await referenceBundle({ copies: 1, numCopies: 100n });
    const { id } = await stageRecoveryUpload({
      bundle,
      burner,
      walletAddr: WALLET,
      proxyAddr: PROXY,
      chainId: CHAIN_ID,
      ivHex: FROZEN_IV_HEX,
    });
    expect(id).toBe(bundle.manifestId);

    const row = await getPendingUploadById(id);
    expect(row).toBeDefined();
    expect(row?.status).toBe("committed");
    expect(row?.manifestId).toBe(bundle.manifestId);
    expect(row?.ivHex).toBe(FROZEN_IV_HEX);
    expect(row?.walletAddr).toBe(WALLET);
    expect(row?.proxyAddr).toBe(PROXY);
    expect(row?.burnerAddr).toBe(burner.address);

    // Four blobs, each the byte length of the signed data item.
    expect((row!.dataItems.publicMd as Blob).size).toBe(bundle.publicMd.byteCount);
    expect((row!.dataItems.privateEnc as Blob).size).toBe(bundle.privateEnc.byteCount);
    expect((row!.dataItems.metaEvidence as Blob).size).toBe(bundle.metaEvidence.byteCount);
    expect((row!.dataItems.manifest as Blob).size).toBe(bundle.manifest.byteCount);

    const fa = row?.formArgs as {
      topUp: {
        to: string;
        value: bigint;
        data: string;
        expectedBalanceWinc: bigint;
        costWinc: bigint;
      };
      turboTopUpWei: bigint;
    };
    // ceil(1_000_000 * 11 / 10) = 1_100_000
    expect(fa.topUp.expectedBalanceWinc).toBe(1_100_000n);
    expect(typeof fa.topUp.expectedBalanceWinc).toBe("bigint");
    // The un-buffered cost is persisted so resume's credit wait keys on it.
    expect(fa.topUp.costWinc).toBe(1_000_000n);
    expect(typeof fa.topUp.costWinc).toBe("bigint");
    expect(fa.turboTopUpWei).toBe(42_000_000_000n);
    expect(typeof fa.turboTopUpWei).toBe("bigint");
    expect(fa.topUp.to).toBe(TURBO_HOSTED);

    // The cost query covered all four items.
    expect(vi.mocked(turbo.getCost)).toHaveBeenCalledWith(
      expect.objectContaining({ items: expect.arrayContaining([expect.any(Object)]) }),
    );
    const costArg = vi.mocked(turbo.getCost).mock.calls[0][0];
    expect(costArg.items).toHaveLength(4);
  });

  it("sizes a zero top-up (skips wincToWei) when the balance already covers the cost", async () => {
    vi.mocked(turbo.getBalance).mockResolvedValue({ winc: 10_000_000n }); // > expected 1.1M

    const bundle = await referenceBundle({ copies: 1, numCopies: 100n });
    await stageRecoveryUpload({
      bundle,
      burner,
      walletAddr: WALLET,
      proxyAddr: PROXY,
      chainId: CHAIN_ID,
      ivHex: FROZEN_IV_HEX,
    });

    expect(vi.mocked(turbo.wincToWei)).not.toHaveBeenCalled();
    const row = await getPendingUploadById(bundle.manifestId);
    const fa = row?.formArgs as { turboTopUpWei: bigint };
    expect(fa.turboTopUpWei).toBe(0n);
  });

  it("free-tier bundles (cost 0n) stage without ever touching the Payment Service", async () => {
    // Mirrors runPreflight step 10: zero cost ⇒ zero-shape topUp, and the
    // Payment Service is never contacted — staging a small listing's recovery
    // survives a Payment-Service outage.
    vi.mocked(turbo.getCost).mockResolvedValue({ winc: 0n });
    vi.mocked(turbo.getBalance).mockRejectedValue(new TypeError("Load failed"));
    vi.mocked(turbo.getTurboPaymentWallet).mockRejectedValue(new TypeError("Load failed"));

    const bundle = await referenceBundle({ copies: 1, numCopies: 100n });
    await stageRecoveryUpload({
      bundle,
      burner,
      walletAddr: WALLET,
      proxyAddr: PROXY,
      chainId: CHAIN_ID,
      ivHex: FROZEN_IV_HEX,
    });

    expect(vi.mocked(turbo.getBalance)).not.toHaveBeenCalled();
    expect(vi.mocked(turbo.getTurboPaymentWallet)).not.toHaveBeenCalled();
    expect(vi.mocked(turbo.wincToWei)).not.toHaveBeenCalled();
    expect(vi.mocked(turbo.buildTopUpTx)).not.toHaveBeenCalled();

    const row = await getPendingUploadById(bundle.manifestId);
    const fa = row?.formArgs as {
      topUp: { to: string; value: bigint; data: string; expectedBalanceWinc: bigint; costWinc: bigint };
      turboTopUpWei: bigint;
    };
    expect(fa.turboTopUpWei).toBe(0n);
    expect(fa.topUp.value).toBe(0n);
    expect(fa.topUp.costWinc).toBe(0n);
    expect(fa.topUp.expectedBalanceWinc).toBe(0n);
    expect(fa.topUp.to).toBe("0x0000000000000000000000000000000000000000");
    expect(fa.topUp.data).toBe("0x");
  });
});
