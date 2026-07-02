// Cross-device brick recovery (M15).
//
// Distinct from `recover-content.ts` (re-list): that path `userDecrypt`s the
// AES key only to re-encrypt the plaintext under a FRESH key/IV/handle and
// publish a brand-NEW listing — nothing on-chain is reused. M15 instead
// reproduces the SAME Arweave bundle for an EXISTING on-chain listing whose
// `createListing` mined but whose four-item Turbo upload never finished (the
// publisher's device died in between). The rebuilt `manifestId` MUST equal
// the on-chain `Listing.manifestId`, so this flow cannot call `runPreflight`
// (it `generateKey()`/`generateIv()`s and re-runs non-deterministic FHE).
// Instead it composes the deterministic primitives directly with the
// on-chain `keyCt` (fed back in as the metaEvidence `fheHandleHex`) and `iv`.
//
// Why byte-identical reproduction works (carry-forwards from M1/M5/M8):
//   - The on-chain `Listing.keyCt` IS the publish-time `inputKeyCt` — FHEVM
//     handles are content-addressed, so `FHE.fromExternal(inputKeyCt, …)`
//     stores a handle equal to the input. Feeding it back as `fheHandleHex`
//     reproduces the original metaEvidence.
//   - `Listing.iv` is committed in plaintext; re-encrypting with the
//     userDecrypted AES key + that IV reproduces `private.enc` byte-for-byte
//     (AES-GCM is deterministic for fixed (key, iv, plaintext)).
//   - RFC-6979 ANS-104 signing + stable JSON field order reproduce the four
//     data-item ids and therefore the manifest id.
// The manifest-verify gate (`RecoveryManifestMismatchError`) fails safe on
// any drift, so a wrong re-supplied file can never publish a garbage bundle.

import { hexToBytes, type Address, type Hex } from "viem";

import type { Burner, BurnerEthereumSigner } from "@/lib/burner";

import { encryptPrivate } from "./aes";
import { prependFileHeader } from "./file-metadata";
import { buildSignedBundle, type SignedBundle } from "./arweave-bundle";
import { put as putPendingUpload } from "./pending-uploads";
import {
  buildTopUpTx,
  getBalance,
  getCost,
  getTurboPaymentWallet,
  wincToWei,
} from "./turbo";

// 1.1× headroom on the Turbo cost estimate, rounded up. Mirrors
// `TURBO_COST_BUFFER_{NUM,DEN}` in `use-publish-flow.ts`; re-declared locally
// (rather than imported) because `use-publish-flow.ts` imports this directory
// and the constant is module-private there — same anti-cycle precedent as
// the duplicated gas-limit constant in `upload.ts`.
const TURBO_COST_BUFFER_NUM = 11n;
const TURBO_COST_BUFFER_DEN = 10n;

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/** Inverse of the contract's `NumCopiesCategory.One → numCopies = 1`
 *  normalization (`FHEListingsGate.sol`). The publish form only ever wrote a
 *  real `numCopies` into metaEvidence for the Limited(`N`=1) case; Single
 *  (`One`=0) and Unlimited (`Infinite`=2) both serialized `0`. Recovery must
 *  reconstruct the FORM value, not the raw on-chain `numCopies`, or a
 *  Single-copy listing (the most common kind) would never re-hash to its
 *  original manifest. */
export function formNumCopiesFromChain(copies: number, onChainNumCopies: bigint): bigint {
  return copies === 1 ? onChainNumCopies : 0n;
}

/** Thrown when the rebuilt bundle's `manifestId` does not match the on-chain
 *  `Listing.manifestId` — i.e. the re-supplied markdown / private file (or a
 *  drifted field) do not reproduce the original bundle. Fail-safe: nothing is
 *  uploaded. */
export class RecoveryManifestMismatchError extends Error {
  readonly rebuilt: Hex;
  readonly expected: Hex;
  constructor(rebuilt: Hex, expected: Hex) {
    super(
      `recovery manifest mismatch: rebuilt ${rebuilt} != on-chain ${expected} — the supplied files don't reproduce this listing`,
    );
    this.name = "RecoveryManifestMismatchError";
    this.rebuilt = rebuilt;
    this.expected = expected;
  }
}

export interface RebuildRecoveryBundleArgs {
  /** The re-derived burner's ANS-104 signer (`burner.ethereumSigner`). */
  signer: BurnerEthereumSigner;
  /** 16-byte AES key recovered via `userDecrypt` of the on-chain `keyCt`. */
  key: Uint8Array;
  /** `Listing.iv` — used VERBATIM as the AES-GCM IV and the metaEvidence `ivHex`. */
  ivHex: Hex;
  /** `Listing.keyCt` — used VERBATIM as the metaEvidence `fheHandleHex`
   *  (equals the publish-time `inputKeyCt`; see file header). */
  fheHandleHex: Hex;
  title: string;
  priceCentsUSD: bigint;
  copies: 0 | 1 | 2;
  releaseStrategy: 0 | 1 | 2;
  /** ALREADY form-reconstructed by the caller via `formNumCopiesFromChain`. */
  numCopies: bigint;
  /** Original public markdown bytes (re-supplied by the publisher). */
  publicMd: Uint8Array;
  /** Original private file plaintext (re-supplied by the publisher). */
  privateFile: Uint8Array;
  /** Re-supplied file name + MIME (M25.1). Post-M25.1 listings encrypted a
   *  metadata header into the plaintext, so reproduction must rebuild it from the
   *  same name/type; legacy listings carry none and rebuild from the raw bytes
   *  (the manifest-verify fallback below covers both). */
  fileName?: string;
  contentType?: string;
  /** `Listing.manifestId` — the rebuilt bundle must hash to this. */
  expectedManifestId: Hex;
}

/** Re-encrypt the private file with the on-chain IV + recovered key, rebuild
 *  the four signed ANS-104 data items, and assert the manifest id matches the
 *  on-chain commitment. Pure — arbundles + WebCrypto only, no network. The
 *  `description` field is intentionally omitted (the v1 form never collected
 *  it → metaEvidence `buildMetaEvidence` defaults it to `title`, matching
 *  publish).
 *
 *  Two reproduction attempts (M25.1), in order:
 *    1. WITH the metadata header (`prependFileHeader`) — post-M25.1 publishes
 *       prepend the file name/MIME to the plaintext, so this matches a current
 *       listing recovered from a freshly re-picked file.
 *    2. The raw bytes verbatim — matches a LEGACY (pre-M25.1, headerless) listing
 *       AND a file pre-filled straight from Arweave's `private.enc` (which already
 *       contains the header bytes). Skipped when attempt 1 used the raw bytes (no
 *       name/type to prepend → nothing would differ).
 *  Only on a miss of every attempt does it throw — preserving the fail-safe. */
export async function rebuildRecoveryBundle(a: RebuildRecoveryBundleArgs): Promise<SignedBundle> {
  const iv = hexToBytes(a.ivHex);
  const buildFor = async (plaintext: Uint8Array): Promise<SignedBundle> => {
    const privateEnc = await encryptPrivate({ key: a.key, iv, plaintext });
    return buildSignedBundle({
      signer: a.signer,
      publicMd: a.publicMd,
      privateEnc,
      metaEvidence: {
        title: a.title,
        priceCentsUSD: a.priceCentsUSD,
        copies: a.copies,
        releaseStrategy: a.releaseStrategy,
        numCopies: a.numCopies,
        ivHex: a.ivHex,
        fheHandleHex: a.fheHandleHex,
      },
    });
  };
  const matches = (b: SignedBundle) =>
    b.manifestId.toLowerCase() === a.expectedManifestId.toLowerCase();

  const withHeader = prependFileHeader(a.fileName, a.contentType, a.privateFile);
  const headered = await buildFor(withHeader);
  if (matches(headered)) return headered;

  // `prependFileHeader` returns the same reference when there's no name/type to
  // record, so this only re-runs when attempt 1 actually added a header.
  if (withHeader !== a.privateFile) {
    const raw = await buildFor(a.privateFile);
    if (matches(raw)) return raw;
  }

  throw new RecoveryManifestMismatchError(headered.manifestId, a.expectedManifestId);
}

export interface StageRecoveryUploadArgs {
  bundle: SignedBundle;
  burner: Burner;
  walletAddr: Address;
  proxyAddr: Address;
  chainId: number;
  /** `Listing.iv` — persisted on the row so the banner/resume path doesn't
   *  re-derive it. */
  ivHex: Hex;
}

/** Size the Turbo top-up exactly as preflight does and write a `"committed"`
 *  `PendingUpload` row keyed by the manifest id, so `resumeUpload` can drive
 *  the four uploads (and self-fund a fresh top-up if the burner's Turbo
 *  balance is short). Returns the row id (= manifestId). */
export async function stageRecoveryUpload(
  args: StageRecoveryUploadArgs,
): Promise<{ id: Hex }> {
  const { bundle, burner, walletAddr, proxyAddr, chainId, ivHex } = args;
  const burnerPrivateKeyHex = burner.privateKeyHex;

  const items = [bundle.publicMd, bundle.privateEnc, bundle.metaEvidence, bundle.manifest];
  const cost = await getCost({
    items: items.map((i) => ({ byteCount: i.byteCount })),
    burnerPrivateKeyHex,
    chainId,
  });
  // ceil(cost * 11 / 10)
  const expectedBalanceWinc =
    (cost.winc * TURBO_COST_BUFFER_NUM + TURBO_COST_BUFFER_DEN - 1n) / TURBO_COST_BUFFER_DEN;

  let turboTopUpWei = 0n;
  let topUpFields: { to: Address; value: bigint; data: Hex };
  if (cost.winc === 0n) {
    // Free tier ⇒ no Payment-Service dependency — mirrors `runPreflight`
    // step 10, so recovering a small listing survives a Payment-Service
    // outage. `resumeUpload` skips its balance/funding block on
    // `costWinc === 0n`, so the zero-shape is never used for a tx.
    topUpFields = { to: ZERO_ADDRESS, value: 0n, data: "0x" };
  } else {
    const balance = await getBalance({
      burnerAddress: burner.address,
      burnerPrivateKeyHex,
      chainId,
    });
    const deficitWinc =
      expectedBalanceWinc > balance.winc ? expectedBalanceWinc - balance.winc : 0n;
    turboTopUpWei =
      deficitWinc === 0n ? 0n : await wincToWei({ winc: deficitWinc, burnerPrivateKeyHex, chainId });

    const paymentWallet = await getTurboPaymentWallet({ chainId });
    topUpFields = buildTopUpTx({
      amountWei: turboTopUpWei,
      destinationAddress: burner.address,
      paymentWallet: paymentWallet.ethereum,
    });
  }

  const id = bundle.manifestId;
  await putPendingUpload({
    id,
    walletAddr,
    chainId,
    burnerAddr: burner.address,
    proxyAddr,
    manifestId: bundle.manifestId,
    ivHex,
    dataItems: {
      publicMd: new Blob([bundle.publicMd.signedBytes as BlobPart]),
      privateEnc: new Blob([bundle.privateEnc.signedBytes as BlobPart]),
      metaEvidence: new Blob([bundle.metaEvidence.signedBytes as BlobPart]),
      manifest: new Blob([bundle.manifest.signedBytes as BlobPart]),
    },
    formArgs: {
      topUp: {
        to: topUpFields.to,
        value: topUpFields.value,
        data: topUpFields.data,
        expectedBalanceWinc,
        costWinc: cost.winc,
      },
      turboTopUpWei,
    },
    status: "committed",
    createdAt: Date.now(),
  });

  return { id };
}
