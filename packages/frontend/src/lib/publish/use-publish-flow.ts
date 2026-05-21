// Pre-flight orchestrator for the publish flow (M11).
//
// Runs the entire pipeline that happens BEFORE any wallet popup:
//   1. Validate form inputs.
//   2. AES-128-GCM encrypt the private file (M5).
//   3. Predict the BurnerProxy address (single source of truth for the
//      FHE-input signer binding and the on-chain `msg.sender` of
//      `createListing`).
//   4. FHE-encrypt the AES key against that predicted proxy (M6).
//   5. Build ERC-1497 metaEvidence (M8).
//   6. Sign the four ANS-104 data items in spec order (M8).
//   7. Surface `manifestId = sha256(manifest data-item signature)`.
//   8. RFC-6979 sign the EIP-712 `RegisterBurner({wallet})` envelope so
//      the wallet's first-listing `fundAndRegister(burnerEOA, sig)` does
//      not add a wallet popup (M3.1).
//   9. Read on-chain registry state (`burnerOwner` + `proxyCodeSize`) to
//      pick the first-listing vs subsequent-listing commit shape.
//  10. Size the Turbo top-up: query the burner's Turbo balance, compute
//      `cost * 1.1` headroom, convert the deficit winc → wei, and build
//      the standalone Payment-Service top-up tx fields. M12 signs and
//      broadcasts that tx outside `executeBatch`.
//  11. Persist a `PendingUpload` row keyed by `manifestId` BEFORE
//      returning — the user can reload between Publish click and the
//      wallet popup without losing the pre-flight output.
//
// Determinism (carry-forwards from M1/M5/M6/M8): RFC-6979 secp256k1
// signing + byte-deterministic AES-GCM + JSON stringification with
// stable field order means that for fixed `(burner, form inputs,
// AES key, AES IV, FHE handle/proof)` the orchestrator output is
// reproducible byte-for-byte. M15 cross-device recovery leans on the
// same property when re-encrypting from `Listing.iv` + the userDecrypted
// AES key on a fresh device.
//
// File name `use-publish-flow.ts` is forward-looking: M13 will wrap the
// orchestrator in a Preact hook that exposes a phase-state machine to
// the publish-page status panel. M11 only ships the pure async core.

import { bytesToHex, createPublicClient, http, stringToHex } from "viem";
import type { Address, Hex, PublicClient } from "viem";

import { BurnerProxyFactory, BurnerRegistry, FHEListingsGate } from "@/contracts";
import { type Burner, predictProxyAddress, signRegisterBurner } from "@/lib/burner";
import { rpcUrlsFor } from "@/lib/chain-config";

import { encryptPrivate, generateIv, generateKey } from "./aes";
import { buildSignedBundle, type SignedBundle } from "./arweave-bundle";
import { encryptAesKey, type FheNetwork } from "./fhe";
import { put as putPendingUpload, type PendingUpload } from "./pending-uploads";
import { buildTopUpTx, getBalance, getCost, getTurboPaymentWallet, wincToWei } from "./turbo";

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/** 1.1× headroom on the Turbo cost estimate, rounded up. */
const TURBO_COST_BUFFER_NUM = 11n;
const TURBO_COST_BUFFER_DEN = 10n;

export interface PublishFormInputs {
  /** Display title; UTF-8 must be ≤32 bytes (the contract's `bytes32 title`). */
  readonly title: string;
  /** Optional long-form description (defaults to title in metaEvidence). */
  readonly description?: string;
  readonly priceCentsUSD: bigint;
  readonly copies: 0 | 1 | 2;
  readonly releaseStrategy: 0 | 1 | 2;
  readonly numCopies: bigint;
  /** Bytes for `public.md` (UTF-8 already encoded). */
  readonly publicMd: Uint8Array;
  /** Bytes for the private file (any content type). */
  readonly privateFile: Uint8Array;
  /** Optional juror stake / extra msg.value forwarded by the wallet on the
   *  first-listing `fundAndRegister` call. Defaults to 0. */
  readonly extraStakeWei?: bigint;
}

/** Live on-chain reads the orchestrator needs in step 9. Behind a tiny
 *  injectable interface so the integration test can run without spinning
 *  up a real viem client. */
export interface RegistryStateReader {
  /** `BurnerRegistry.burnerOwner(burnerEOA)`. Returns `address(0)` when
   *  the burner has never been registered. */
  burnerOwner(burnerEOA: Address): Promise<Address>;
  /** Byte length of the contract code deployed at `proxyAddr`. `0n` when
   *  no proxy has been CREATE2-deployed yet. */
  proxyCodeSize(proxyAddr: Address): Promise<bigint>;
}

export interface PreflightDeps {
  readonly burner: Burner;
  readonly walletAddr: Address;
  readonly chainId: number;
  /** Override for the FHE SDK's `network` field. Defaults to
   *  `rpcUrlsFor(chainId)[0]`. */
  readonly fheNetwork?: FheNetwork;
  /** Override for the registry-state reader. Defaults to a viem-backed
   *  reader against `rpcUrlsFor(chainId)[0]`. */
  readonly registry?: RegistryStateReader;
}

/** ABI-shaped `createListing` input. M12 turns this into calldata via the
 *  existing `formatCreateListingArgs` helper in `publish.tsx`. */
export interface PreflightCreateListingArgs {
  readonly title: Hex;
  readonly priceCentsUSD: bigint;
  readonly copies: 0 | 1 | 2;
  readonly releaseStrategy: 0 | 1 | 2;
  readonly numCopies: bigint;
  readonly inputKeyCt: Hex;
  readonly inputProof: Hex;
  readonly iv: Hex;
  readonly manifestId: Hex;
  readonly metaEvidenceURI: string;
}

/** Standalone Turbo top-up tx the burner broadcasts before `executeBatch`. */
export interface PreflightTopUp {
  /** Turbo's hosted Payment-Service ETH wallet. */
  readonly to: Address;
  /** Wei to forward. `0n` when the burner already has enough Turbo credit. */
  readonly value: bigint;
  /** UTF-8 hex of `"turboCreditDestinationAddress=" + burnerAddr`. */
  readonly data: Hex;
  /** Threshold the burner's Turbo balance (in winc) must reach before M14
   *  starts uploading. `cost * 1.1` ceil-rounded. */
  readonly expectedBalanceWinc: bigint;
}

export interface PreflightOutput {
  /** All four signed ANS-104 data items in spec order. */
  readonly dataItems: SignedBundle;
  /** `bundle.manifestId` — the bytes32 hex committed on-chain as
   *  `Listing.manifestId` and the base of `arweave.net/<id>`. */
  readonly manifestId: Hex;
  readonly formArgs: PreflightCreateListingArgs;
  readonly chainId: number;
  readonly walletAddr: Address;
  readonly burnerAddr: Address;
  readonly proxyAddr: Address;
  /** 0x-prefixed 12-byte hex of the AES-GCM IV (= `Listing.iv`). */
  readonly ivHex: Hex;
  /** Wei the wallet's pay-from-wallet popup must forward to the burner so
   *  the burner can fund its own Turbo balance. `0n` on subsequent
   *  listings when the burner already has enough credit. */
  readonly turboTopUpWei: bigint;
  readonly topUp: PreflightTopUp;
  /** `burnerOwner == 0 && proxyCodeSize == 0`. M12 branches on this. */
  readonly isFirstListing: boolean;
  /** RFC-6979 EIP-712 sig over `RegisterBurner({wallet})`. Present only
   *  when `isFirstListing` is true. */
  readonly registerSig?: Hex;
}

/** Default registry reader backed by a stateless viem client. */
export function makeRegistryStateReader({
  publicClient,
  registryAddress,
}: {
  publicClient: PublicClient;
  registryAddress: Address;
}): RegistryStateReader {
  return {
    async burnerOwner(burnerEOA: Address): Promise<Address> {
      return (await publicClient.readContract({
        address: registryAddress,
        abi: BurnerRegistry.abi,
        functionName: "burnerOwner",
        args: [burnerEOA],
      })) as Address;
    },
    async proxyCodeSize(proxyAddr: Address): Promise<bigint> {
      const code = await publicClient.getCode({ address: proxyAddr });
      if (!code || code === "0x") return 0n;
      return BigInt((code.length - 2) / 2);
    },
  };
}

function defaultRegistryReader(chainId: number): RegistryStateReader {
  const rpcUrl = rpcUrlsFor(chainId)[0];
  if (!rpcUrl) {
    throw new Error(`runPreflight: no RPC URL configured for chain ${chainId}`);
  }
  const publicClient = createPublicClient({ transport: http(rpcUrl) });
  return makeRegistryStateReader({
    publicClient,
    registryAddress: BurnerRegistry.address as Address,
  });
}

function validateForm(form: PublishFormInputs): void {
  if (form.title.trim().length === 0) {
    throw new Error("runPreflight: title is required");
  }
  const titleBytes = new TextEncoder().encode(form.title);
  if (titleBytes.length > 32) {
    throw new Error(`runPreflight: title is too long (${titleBytes.length} bytes; max 32)`);
  }
  if (form.priceCentsUSD < 0n) {
    throw new Error("runPreflight: priceCentsUSD must be non-negative");
  }
  if (form.copies !== 0 && form.copies !== 1 && form.copies !== 2) {
    throw new Error(`runPreflight: unsupported copies value ${form.copies}`);
  }
  if (form.releaseStrategy !== 0 && form.releaseStrategy !== 1 && form.releaseStrategy !== 2) {
    throw new Error(`runPreflight: unsupported releaseStrategy ${form.releaseStrategy}`);
  }
  if (form.numCopies < 0n) {
    throw new Error("runPreflight: numCopies must be non-negative");
  }
  if (form.publicMd.byteLength === 0) {
    throw new Error("runPreflight: publicMd is empty");
  }
  if (form.privateFile.byteLength === 0) {
    throw new Error("runPreflight: private file is empty");
  }
}

/** Drive the entire pre-flight pipeline. No wallet prompts; the only EIP-712
 *  signature inside is the burner's own `RegisterBurner` envelope (RFC-6979
 *  deterministic, signed by the software-held burner key — never the wallet). */
export async function runPreflight(
  form: PublishFormInputs,
  deps: PreflightDeps
): Promise<PreflightOutput> {
  validateForm(form);

  const burnerAddr = deps.burner.address;
  const burnerPrivateKeyHex = deps.burner.privateKeyHex;
  const extraStakeWei = form.extraStakeWei ?? 0n;

  // Step 2 — AES-GCM encrypt. AES key never leaves this stack frame;
  // FHE step below consumes it, then the local binding is zeroed.
  const aesKey = generateKey();
  const aesIv = generateIv();
  const privateEnc = await encryptPrivate({
    key: aesKey,
    iv: aesIv,
    plaintext: form.privateFile,
  });
  const ivHex = bytesToHex(aesIv);

  // Step 3 — predict proxy. Single source of truth for FHE signer +
  // on-chain msg.sender. Pure JS, no RPC.
  const proxyAddr = predictProxyAddress({
    burnerEOA: burnerAddr,
    factoryAddress: BurnerProxyFactory.address as Address,
  });

  // Step 4 — FHE encrypt the AES key bound to the predicted proxy.
  const fheNetwork = deps.fheNetwork ?? rpcUrlsFor(deps.chainId)[0];
  if (!fheNetwork) {
    throw new Error(`runPreflight: no FHE network configured for chain ${deps.chainId}`);
  }
  const { handle: inputKeyCt, proof: inputProof } = await encryptAesKey({
    key: aesKey,
    contractAddress: FHEListingsGate.address as Address,
    signerAddress: proxyAddr,
    network: fheNetwork,
    chainId: deps.chainId,
  });
  // Defensive scrub. JS does not guarantee that this clears every copy of
  // the bytes in heap memory, but it eliminates the most obvious leak path
  // (the local binding) so any downstream `await` cannot resurface the key.
  aesKey.fill(0);

  // Steps 5–7 — metaEvidence + four signed data items + manifestId.
  const dataItems = await buildSignedBundle({
    signer: deps.burner.ethereumSigner,
    publicMd: form.publicMd,
    privateEnc,
    metaEvidence: {
      title: form.title,
      description: form.description,
      priceCentsUSD: form.priceCentsUSD,
      copies: form.copies,
      releaseStrategy: form.releaseStrategy,
      numCopies: form.numCopies,
      ivHex,
      fheHandleHex: inputKeyCt,
    },
  });
  const { manifestId } = dataItems;
  const metaEvidenceURI = `https://arweave.net/${dataItems.manifest.id}`;

  // Step 8 — burner-signed RegisterBurner envelope. Deterministic (RFC
  // 6979), no wallet prompt. Always computed; emitted in the output only
  // when step 9 confirms the first-listing branch.
  const registerSig = await signRegisterBurner({
    burner: deps.burner,
    wallet: deps.walletAddr,
    registryAddress: BurnerRegistry.address as Address,
    chainId: deps.chainId,
  });

  // Step 9 — registry + proxy bytecode state.
  const registry = deps.registry ?? defaultRegistryReader(deps.chainId);
  const [owner, codeSize] = await Promise.all([
    registry.burnerOwner(burnerAddr),
    registry.proxyCodeSize(proxyAddr),
  ]);
  const isFirstListing = owner.toLowerCase() === ZERO_ADDRESS && codeSize === 0n;

  // Step 10 — Turbo cost vs balance.
  const items = [
    dataItems.publicMd,
    dataItems.privateEnc,
    dataItems.metaEvidence,
    dataItems.manifest,
  ];
  const costResp = await getCost({
    items: items.map((i) => ({ byteCount: i.byteCount })),
    burnerPrivateKeyHex,
    chainId: deps.chainId,
  });
  // ceil(cost * 11 / 10)
  const expectedBalanceWinc =
    (costResp.winc * TURBO_COST_BUFFER_NUM + TURBO_COST_BUFFER_DEN - 1n) / TURBO_COST_BUFFER_DEN;
  const balanceResp = await getBalance({
    burnerAddress: burnerAddr,
    burnerPrivateKeyHex,
    chainId: deps.chainId,
  });
  const turboTopUpWinc =
    expectedBalanceWinc > balanceResp.winc ? expectedBalanceWinc - balanceResp.winc : 0n;
  const turboTopUpWei =
    turboTopUpWinc === 0n
      ? 0n
      : await wincToWei({
          winc: turboTopUpWinc,
          burnerPrivateKeyHex,
          chainId: deps.chainId,
        });
  const paymentWallet = await getTurboPaymentWallet({ chainId: deps.chainId });
  const topUpFields = buildTopUpTx({
    amountWei: turboTopUpWei,
    destinationAddress: burnerAddr,
    paymentWallet: paymentWallet.ethereum,
  });
  const topUp: PreflightTopUp = {
    to: topUpFields.to,
    value: topUpFields.value,
    data: topUpFields.data,
    expectedBalanceWinc,
  };

  const formArgs: PreflightCreateListingArgs = {
    title: stringToHex(form.title, { size: 32 }),
    priceCentsUSD: form.priceCentsUSD,
    copies: form.copies,
    releaseStrategy: form.releaseStrategy,
    numCopies: form.numCopies,
    inputKeyCt,
    inputProof,
    iv: ivHex,
    manifestId,
    metaEvidenceURI,
  };

  // Step 11 — persist BEFORE returning. M12 picks up exactly this row by
  // `manifestId` even if the user reloads between Publish click and the
  // wallet popup. `formArgs` here carries everything M12/M14 need to
  // reconstruct calldata + the top-up tx; the AES key is intentionally
  // absent (M5 carry-forward — recovery flows through M15 `userDecrypt`).
  const pending: PendingUpload = {
    id: manifestId,
    walletAddr: deps.walletAddr,
    chainId: deps.chainId,
    burnerAddr,
    proxyAddr,
    manifestId,
    ivHex,
    dataItems: {
      publicMd: new Blob([dataItems.publicMd.signedBytes as BlobPart]),
      privateEnc: new Blob([dataItems.privateEnc.signedBytes as BlobPart]),
      metaEvidence: new Blob([dataItems.metaEvidence.signedBytes as BlobPart]),
      manifest: new Blob([dataItems.manifest.signedBytes as BlobPart]),
    },
    formArgs: {
      createListing: formArgs,
      topUp,
      turboTopUpWei,
      isFirstListing,
      registerSig: isFirstListing ? registerSig : undefined,
      extraStakeWei,
    },
    status: "preflight",
    createdAt: Date.now(),
  };
  await putPendingUpload(pending);

  return {
    dataItems,
    manifestId,
    formArgs,
    chainId: deps.chainId,
    walletAddr: deps.walletAddr,
    burnerAddr,
    proxyAddr,
    ivHex,
    turboTopUpWei,
    topUp,
    isFirstListing,
    registerSig: isFirstListing ? registerSig : undefined,
  };
}
