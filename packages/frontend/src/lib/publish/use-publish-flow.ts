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
//      broadcasts that tx outside `executeBatch`. When every item fits
//      Turbo's free tier the whole step is a zero-shape with NO
//      Payment-Service calls, so a Payment-Service outage can't block a
//      publish that needs no credit.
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

import {
  bytesToHex,
  createPublicClient,
  encodeFunctionData,
  fallback,
  http,
  stringToHex,
} from "viem";
import type {
  Address,
  Chain,
  Hex,
  PublicClient,
  WalletClient,
} from "viem";

import { BurnerProxyFactory, BurnerRegistry, FHEListingsGate } from "@/contracts";
import {
  type Burner,
  createBurnerBroadcaster,
  encodeExecuteBatch,
  encodeFactoryDeployProxy,
  encodeFundAndRegister,
  predictProxyAddress,
  signRegisterBurner,
} from "@/lib/burner";
import { rpcUrlsFor } from "@/lib/chain-config";

import { encryptPrivate, generateIv, generateKey } from "./aes";
import { prependFileHeader } from "./file-metadata";
import { buildSignedBundle, type SignedBundle } from "./arweave-bundle";
import { encryptAesKey, type FheNetwork } from "./fhe";
import {
  markStatus as markPendingUploadStatus,
  put as putPendingUpload,
  update as updatePendingUpload,
  type PendingUpload,
} from "./pending-uploads";
import {
  buildTopUpTx,
  getBalance,
  getCost,
  getTurboPaymentWallet,
  submitFundTransaction,
  wincToWei,
} from "./turbo";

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
  /** Original file name + MIME, captured from the picked `File` (M25.1). A
   *  versioned header (`prependFileHeader`) records them INSIDE the AES plaintext
   *  so the buyer's download restores the real name/extension without leaking it
   *  via a public Arweave tag. Absent ⇒ no header (legacy-shaped plaintext). */
  readonly fileName?: string;
  readonly contentType?: string;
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

/** ABI-shaped `createListing` input. M12's `commitListing` encodes this
 *  directly via `viem.encodeFunctionData` — no positional-tuple helper.
 *
 *  `stakedWei` is NOT an ABI input — `createListing` reads it from
 *  `msg.value` — but it travels with the rest of the form payload so M13's
 *  publish page can pass it through to `commitListing({ stakedWei })`
 *  without re-reading form state. M13 is the owner of the field; M12 still
 *  accepts it as an explicit `CommitListingInput.stakedWei` parameter. */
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
  readonly stakedWei: bigint;
}

/** Standalone Turbo top-up tx the burner broadcasts before `executeBatch`. */
export interface PreflightTopUp {
  /** Turbo's hosted Payment-Service ETH wallet. Zero address when every data
   *  item fits Turbo's free tier — preflight then never contacts the Payment
   *  Service and no top-up tx is ever broadcast (`value` is `0n`). */
  readonly to: Address;
  /** Wei to forward. `0n` when the burner already has enough Turbo credit. */
  readonly value: bigint;
  /** UTF-8 hex of `"turboCreditDestinationAddress=" + burnerAddr`. */
  readonly data: Hex;
  /** Threshold the burner's Turbo balance (in winc) must reach before M14
   *  starts uploading. `cost * 1.1` ceil-rounded. */
  readonly expectedBalanceWinc: bigint;
  /** The UN-buffered upload cost in winc (no 1.1× headroom). The credit-wait
   *  EXIT compares against this while funding still targets the buffered
   *  `expectedBalanceWinc`: a balance landing a few winc short of the buffer
   *  (lossy winc→wei→winc round-trip) still clears the real cost, so the wait
   *  can't hang on that gap. `0n` when every item fits Turbo's free tier. */
  readonly costWinc: bigint;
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
  const urls = rpcUrlsFor(chainId);
  if (urls.length === 0) {
    throw new Error(`runPreflight: no RPC URL configured for chain ${chainId}`);
  }
  // A5: fail over across the full node list — this registry-state read runs in
  // the live preflight, so a down node 0 must not block the publish. Mirrors
  // `viem-provider.tsx`'s `useViem`; no bare single-RPC pin on the money path.
  const publicClient = createPublicClient({
    transport: fallback(urls.map((u) => http(u))),
  });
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
  // FHE step below consumes it, then the local binding is zeroed. The file
  // name/MIME are recorded in a versioned header prepended to the plaintext
  // (M25.1) so they ride INSIDE the ciphertext — private, not a public tag.
  const aesKey = generateKey();
  const aesIv = generateIv();
  const plaintext = prependFileHeader(form.fileName, form.contentType, form.privateFile);
  const privateEnc = await encryptPrivate({
    key: aesKey,
    iv: aesIv,
    plaintext,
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
  let turboTopUpWei = 0n;
  let topUpFields: { to: Address; value: bigint; data: Hex };
  if (costResp.winc === 0n) {
    // Every item fits Turbo's free tier ⇒ no funding is needed, so the Payment
    // Service is deliberately never contacted: a Payment-Service outage (the
    // Sepolia endpoint payment.ardrive.dev dropped out of DNS, 2026-07) must
    // not fail a publish that costs nothing. The zero-shape below is never
    // broadcast — commitListing gates the top-up tx on `turboTopUpWei > 0`.
    topUpFields = { to: ZERO_ADDRESS, value: 0n, data: "0x" };
  } else {
    const balanceResp = await getBalance({
      burnerAddress: burnerAddr,
      burnerPrivateKeyHex,
      chainId: deps.chainId,
    });
    const turboTopUpWinc =
      expectedBalanceWinc > balanceResp.winc ? expectedBalanceWinc - balanceResp.winc : 0n;
    turboTopUpWei =
      turboTopUpWinc === 0n
        ? 0n
        : await wincToWei({
            winc: turboTopUpWinc,
            burnerPrivateKeyHex,
            chainId: deps.chainId,
          });
    const paymentWallet = await getTurboPaymentWallet({ chainId: deps.chainId });
    topUpFields = buildTopUpTx({
      amountWei: turboTopUpWei,
      destinationAddress: burnerAddr,
      paymentWallet: paymentWallet.ethereum,
    });
  }
  const topUp: PreflightTopUp = {
    to: topUpFields.to,
    value: topUpFields.value,
    data: topUpFields.data,
    expectedBalanceWinc,
    costWinc: costResp.winc,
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
    stakedWei: extraStakeWei,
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

// ----------------------------------------------------------------------------
// M12 — on-chain commit phase
// ----------------------------------------------------------------------------
//
// Drives the four-tx (first-listing) / three-tx (subsequent) shape from the
// roadmap. The wallet popup is the only user-facing prompt during commit —
// every burner-signed tx after that is silent, nonce-ordered, broadcast in
// quick succession.
//
// Wallet-popup invariant: the wallet signs EXACTLY two things across the
// publish lifecycle — the M1 master-derivation envelope (cached forever) and
// the pay-from-wallet tx below. The burner absorbs every other signature
// (proxy deploy, Turbo top-up, `createListing`, ANS-104 data items). Any
// change here that resurfaces a wallet prompt regresses the architecture's
// whole point — the test suite pins the count.

/** Conservative gas-limit upper bounds for the three burner-signed txs.
 *
 *  These are fronted by the wallet in step 1 (multiplied by `maxFeePerGas`)
 *  so the burner can pay its own gas later without an additional wallet
 *  prompt. Unused gas refunds to the burner; residual stays on the burner
 *  across sessions and is consumed by future listings or `revokeBurner`
 *  withdrawals.
 *
 *  Loose enough to absorb a couple of opcode adds without re-tuning, tight
 *  enough that a malformed call (e.g. infinite loop in a downstream
 *  contract) doesn't drain the wallet's pay-from-wallet `value`. */
export const BURNER_TOPUP_GAS_LIMIT = 60_000n;
export const BURNER_DEPLOY_PROXY_GAS_LIMIT = 300_000n;
export const BURNER_EXECUTE_BATCH_GAS_LIMIT = 1_500_000n;

/** Default safety buffer the wallet adds beyond the computed gas + topUp +
 *  stake total. 0.001 ETH. Residual stays on the burner — recoverable
 *  across sessions. */
export const DEFAULT_COMMIT_GAS_BUFFER_WEI = 1_000_000_000_000_000n;

export interface CommitListingDeps {
  readonly burner: Burner;
  /** Connected wallet's viem WalletClient. Used for the single wallet popup
   *  in step 1. The internal nonce/fee/broadcast path uses `publicClient`. */
  readonly walletClient: WalletClient;
  /** Wallet address. Passed explicitly because some WalletClient
   *  configurations resolve `.account` lazily. */
  readonly walletAddr: Address;
  /** Chain definition the wallet popup uses. Burner-signed txs use the same
   *  `chainId` for EIP-1559 chain binding. */
  readonly walletChain: Chain;
  readonly publicClient: PublicClient;
  readonly chainId: number;
}

/** Itemised funding breakdown surfaced on the `awaitingWallet` phase so the
 *  status panel can show the user exactly what the single pay-from-wallet popup
 *  covers. Display-only — every field is already a term in the `walletTxValue`
 *  formula below, and `walletTxValue` is their (branch-gated) sum. The gas
 *  ceilings are `maxFeePerGas * BURNER_*_GAS_LIMIT` at the commit-time
 *  `estimateFeesPerGas()` (unused gas refunds to the burner across sessions),
 *  so they are only known here — not at preflight. */
export interface FundingPlan {
  /** SR1 per-listing stake forwarded as the inner `createListing` msg.value. */
  readonly stakedWei: bigint;
  /** Proxy-deploy gas ceiling — contributes to `walletTxValue` only on the
   *  first listing (`isFirstListing`). */
  readonly deployGasCeilingWei: bigint;
  /** executeBatch (createListing) gas ceiling — always contributes. */
  readonly listingGasCeilingWei: bigint;
  /** Turbo top-up gas ceiling — contributes only when a top-up is needed
   *  (`turboTopUpWei > 0`). */
  readonly topUpGasCeilingWei: bigint;
  /** Turbo credit deficit forwarded to the burner; `0n` when the burner
   *  already holds enough credit (preflight folds existing credit in as the
   *  netted-out deficit). */
  readonly turboTopUpWei: bigint;
  /** Safety buffer beyond the computed total; residual stays on the burner. */
  readonly gasBufferWei: bigint;
  /** The exact value the wallet popup forwards — the sum of the contributing
   *  terms above (deploy gas only on the first listing; top-up gas + Turbo
   *  top-up only when a top-up is needed). Equals the on-chain `value`. */
  readonly walletTxValue: bigint;
  /** First-listing branch flag — gates the proxy-deploy gas row in the UI. */
  readonly isFirstListing: boolean;
}

/** Coarse-grained commit progress reported to M13's status panel. */
export type CommitPhase =
  | { kind: "awaitingWallet"; plan: FundingPlan }
  | { kind: "broadcasting"; sub: "topup" | "deploy" | "executeBatch"; walletTxHash: Hex; topUpTxHash?: Hex; deployProxyTxHash?: Hex };

export interface CommitListingInput {
  readonly preflight: PreflightOutput;
  /** Forwarded as `msg.value` on the inner `createListing` call (SR1's
   *  per-listing stake binding). Reads from the IDB row's
   *  `formArgs.extraStakeWei` by callers; M13 owns the form-side input. */
  readonly stakedWei: bigint;
  /** Extra ETH the wallet sends beyond gas + stake + topUp. Defaults to
   *  `DEFAULT_COMMIT_GAS_BUFFER_WEI`. */
  readonly gasBufferWei?: bigint;
  /** Optional progress callback. Fired once for each meaningful phase
   *  transition (wallet popup open, then each burner-signed broadcast).
   *  M13's status panel consumes this; tests can pin a spy. */
  readonly onPhase?: (phase: CommitPhase) => void;
}

export interface CommitListingOutput {
  readonly walletTxHash: Hex;
  /** Present only when `preflight.turboTopUpWei > 0`. */
  readonly topUpTxHash?: Hex;
  /** Present only on the first-listing shape. */
  readonly deployProxyTxHash?: Hex;
  readonly executeBatchTxHash: Hex;
}

/** Drive the four-tx (first listing) / three-tx (subsequent) commit shape.
 *
 *  Caller responsibilities:
 *   - Run `runPreflight` first; pass its output here verbatim.
 *   - Provide `stakedWei` separately (it lives on the IDB row as
 *     `formArgs.extraStakeWei`; not duplicated on `PreflightOutput` because
 *     it's a publish-form input, not a pre-flight derivation).
 *   - Provide both viem clients. The wallet client triggers the popup; the
 *     public client drives nonce / fees / broadcast for the burner-signed
 *     steps.
 *
 *  Side effects on the IDB row keyed by `preflight.manifestId`:
 *   - After broadcasting the top-up tx: write `topUpTxId` +
 *     `topUpSignedTxBytes` so M14 resume can re-broadcast deterministically
 *     without re-signing.
 *   - After `executeBatch` broadcast: flip `status` to `"committed"`.
 */
export async function commitListing(
  input: CommitListingInput,
  deps: CommitListingDeps,
): Promise<CommitListingOutput> {
  const { preflight, stakedWei } = input;
  const {
    burnerAddr,
    proxyAddr,
    manifestId,
    formArgs,
    turboTopUpWei,
    topUp,
    isFirstListing,
    registerSig,
  } = preflight;
  const { burner, walletClient, walletAddr, walletChain, publicClient, chainId } = deps;
  const gasBufferWei = input.gasBufferWei ?? DEFAULT_COMMIT_GAS_BUFFER_WEI;
  const onPhase = input.onPhase ?? (() => undefined);

  if (isFirstListing && !registerSig) {
    throw new Error(
      "commitListing: isFirstListing=true but registerSig is missing — re-run preflight",
    );
  }

  // Query EIP-1559 fees once so the wallet's pay-from-wallet `value` and the
  // burner-signed broadcasts use the same upper-bound per gas unit. Any
  // unused gas refunds to the burner.
  const fees = await publicClient.estimateFeesPerGas();
  const { maxFeePerGas } = fees;
  if (typeof maxFeePerGas !== "bigint") {
    throw new Error("commitListing: publicClient.estimateFeesPerGas did not return EIP-1559 fees");
  }

  const topUpGasCeilingWei = maxFeePerGas * BURNER_TOPUP_GAS_LIMIT;
  const deployGasCeilingWei = maxFeePerGas * BURNER_DEPLOY_PROXY_GAS_LIMIT;
  const listingGasCeilingWei = maxFeePerGas * BURNER_EXECUTE_BATCH_GAS_LIMIT;

  const topUpNeeded = turboTopUpWei > 0n;

  // 1. Wallet popup — fundAndRegister on the first listing, raw value
  //    transfer to the burner EOA on subsequent listings. Single tx,
  //    single popup. Anything more regresses the burner invariant.
  let walletTxValue: bigint;
  let walletTxTo: Address;
  let walletTxData: Hex | undefined;
  if (isFirstListing) {
    walletTxValue =
      deployGasCeilingWei +
      listingGasCeilingWei +
      (topUpNeeded ? topUpGasCeilingWei : 0n) +
      turboTopUpWei +
      stakedWei +
      gasBufferWei;
    walletTxTo = BurnerRegistry.address as Address;
    walletTxData = encodeFundAndRegister({ burnerEOA: burnerAddr, sig: registerSig as Hex });
  } else {
    walletTxValue =
      listingGasCeilingWei +
      (topUpNeeded ? topUpGasCeilingWei : 0n) +
      turboTopUpWei +
      stakedWei +
      gasBufferWei;
    walletTxTo = burnerAddr;
    walletTxData = undefined;
  }

  // Surface the itemised funding plan (display-only — no value is recomputed;
  // these are the exact terms of the `walletTxValue` formula above, gated the
  // same way it is). The status panel renders them so the single popup is no
  // longer one opaque prose sentence.
  onPhase({
    kind: "awaitingWallet",
    plan: {
      stakedWei,
      deployGasCeilingWei,
      listingGasCeilingWei,
      topUpGasCeilingWei,
      turboTopUpWei,
      gasBufferWei,
      walletTxValue,
      isFirstListing,
    },
  });
  const walletTxHash = await walletClient.sendTransaction({
    account: walletAddr,
    chain: walletChain,
    to: walletTxTo,
    value: walletTxValue,
    data: walletTxData,
  });
  await publicClient.waitForTransactionReceipt({ hash: walletTxHash });

  // Lock the burner's nonce ONCE — viem's auto-nonce path would re-read
  // between sendTransaction calls and hand back the same value if the
  // previous tx is still in the mempool. Reuses the shared
  // `lib/burner/sign-and-broadcast.ts` helper so `lib/listings/manage.ts`
  // (M13.1 top-up / delist / relist) and `commitListing` lock the same way.
  const broadcaster = await createBurnerBroadcaster({ burner, publicClient, chainId });
  const signAndBroadcast = broadcaster.send;

  // 2. (Conditional.) Standalone Turbo top-up. Signed before broadcast so
  //    the raw bytes can land in IDB for M14 resume rebroadcast.
  let topUpTxHash: Hex | undefined;
  if (topUpNeeded) {
    onPhase({ kind: "broadcasting", sub: "topup", walletTxHash });
    const { hash, serialized } = await signAndBroadcast({
      to: topUp.to,
      value: topUp.value,
      data: topUp.data,
      gas: BURNER_TOPUP_GAS_LIMIT,
    });
    topUpTxHash = hash;

    await updatePendingUpload(manifestId, (row) => ({
      ...row,
      formArgs: {
        ...row.formArgs,
        topUpTxId: hash,
        topUpSignedTxBytes: serialized,
      },
    }));

    // Notify Turbo Payment Service. Fire-and-forget: the SDK is idempotent
    // (server dedupes by txId) and M14 retries on resume, so a transient
    // failure here doesn't block the commit batch.
    void submitFundTransaction({
      txId: hash,
      burnerPrivateKeyHex: burner.privateKeyHex,
      chainId,
    }).catch(() => undefined);
  }

  // 3. (First listing only.) Deploy the burner's proxy. Permissionless
  //    factory; the burner broadcasts so `fundAndRegister`'s value forward
  //    naturally funds the gas (see M3 carry-forward).
  let deployProxyTxHash: Hex | undefined;
  if (isFirstListing) {
    onPhase({ kind: "broadcasting", sub: "deploy", walletTxHash, topUpTxHash });
    const { hash } = await signAndBroadcast({
      to: BurnerProxyFactory.address as Address,
      value: 0n,
      data: encodeFactoryDeployProxy({ burnerEOA: burnerAddr }),
      gas: BURNER_DEPLOY_PROXY_GAS_LIMIT,
    });
    deployProxyTxHash = hash;
  }

  // 4. proxy.executeBatch([createListing(args, iv, manifestId)]). `stakedWei`
  //    threads from the wallet pop -> burner -> proxy -> createListing per
  //    SR1's per-listing binding.
  const createListingCalldata = encodeFunctionData({
    abi: FHEListingsGate.abi,
    functionName: "createListing",
    args: [
      formArgs.title,
      formArgs.priceCentsUSD,
      formArgs.copies,
      formArgs.releaseStrategy,
      formArgs.numCopies,
      formArgs.inputKeyCt,
      formArgs.inputProof,
      formArgs.iv,
      formArgs.manifestId,
      formArgs.metaEvidenceURI,
    ],
  });
  const executeBatchCalldata = encodeExecuteBatch({
    calls: [
      {
        to: FHEListingsGate.address as Address,
        value: stakedWei,
        data: createListingCalldata,
      },
    ],
  });
  onPhase({
    kind: "broadcasting",
    sub: "executeBatch",
    walletTxHash,
    topUpTxHash,
    deployProxyTxHash,
  });
  const { hash: executeBatchTxHash } = await signAndBroadcast({
    to: proxyAddr,
    value: stakedWei,
    data: executeBatchCalldata,
    gas: BURNER_EXECUTE_BATCH_GAS_LIMIT,
  });

  await markPendingUploadStatus(manifestId, "committed");

  return {
    walletTxHash,
    topUpTxHash,
    deployProxyTxHash,
    executeBatchTxHash,
  };
}
