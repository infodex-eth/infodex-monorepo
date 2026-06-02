// Cross-device recovery — `userDecrypt` the on-chain FHE handle back to
// the 16-byte AES key.
//
// M4 grants the FHE ACL via `FHE.allow(keyCt, wallet)` at `createListing`
// time (the resolved wallet, not the proxy), so the connected wallet is
// the canonical decryption recipient. The Zama relayer SDK builds an
// EIP-712 typed-data envelope, MetaMask signs it, and the SDK forwards
// the signature + an ephemeral keypair to the KMS / threshold-decryption
// service. The cleartext returned is shaped per `ClearValueType =
// bigint | boolean | \`0x\${string}\``; the SDK's documentation does not
// pin which variant euint128 takes, so `decryptResultToKey16` handles
// both defensively and zero-pads to 16 bytes.

import { getAddress } from "viem";

import { AES_KEY_BYTES } from "./aes";
import { assertFheWritesEnabled, getFhevmInstance, type FheNetwork } from "./fhe";
import { callFheWorker, fheWorkerAvailable } from "./fhe-worker-client";

/** EIP-712 typed-data signing surface. Matches the shape of viem's
 *  `walletClient.signTypedData`; M15 plugs the connected wallet in. The
 *  `types` shape is the relayer-sdk's `UserDecryptRequestVerification`
 *  envelope and is intentionally loosely typed here so the SDK's own
 *  typed-data builder is the source of truth. */
export type FheSignTypedDataFn = (args: {
  account: `0x${string}`;
  domain: Record<string, unknown>;
  types: Record<string, ReadonlyArray<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, unknown>;
}) => Promise<`0x${string}`>;

const DEFAULT_DURATION_DAYS = 7;

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Normalise a relayer-sdk `ClearValueType` for a euint128 handle into a
 *  left-zero-padded 16-byte `Uint8Array` — the shape `encryptPrivate /
 *  decryptPrivate` expect as the AES key.
 *
 *  The SDK may return:
 *  - `bigint` for numeric FHE types (likely path for euint128),
 *  - `\`0x\${string}\`` hex for byte-shaped FHE types,
 *  - `boolean` for ebool (rejected here — not a euint128 result).
 *
 *  Exported so the test suite can pin both variants without round-tripping
 *  through the full `userDecrypt` flow. */
export function decryptResultToKey16(raw: bigint | boolean | string): Uint8Array {
  const HEX_LEN = AES_KEY_BYTES * 2;

  if (typeof raw === "bigint") {
    if (raw < 0n) {
      throw new Error(`userDecrypt returned negative bigint: ${raw}`);
    }
    const hex = raw.toString(16);
    if (hex.length > HEX_LEN) {
      throw new Error(
        `userDecrypt bigint exceeds ${AES_KEY_BYTES} bytes (got ${Math.ceil(hex.length / 2)})`,
      );
    }
    return hexToBytes(hex.padStart(HEX_LEN, "0"));
  }

  if (typeof raw === "string") {
    const hex = (raw.startsWith("0x") || raw.startsWith("0X") ? raw.slice(2) : raw).toLowerCase();
    if (!/^[0-9a-f]*$/.test(hex)) {
      throw new Error(`userDecrypt returned non-hex string`);
    }
    if (hex.length > HEX_LEN) {
      throw new Error(
        `userDecrypt hex exceeds ${AES_KEY_BYTES} bytes (got ${hex.length / 2})`,
      );
    }
    return hexToBytes(hex.padStart(HEX_LEN, "0"));
  }

  throw new Error(`userDecrypt returned unsupported type for euint128: ${typeof raw}`);
}

/** The cloneable handshake `runDecryptPrepare` returns: the ephemeral
 *  keypair the relayer binds the decryption to, the EIP-712 envelope the
 *  wallet must sign, and the start timestamp (which `runDecryptFinish` must
 *  reuse verbatim so the signature matches). */
export interface DecryptPrepareResult {
  publicKey: string;
  privateKey: string;
  eip712: {
    domain: Record<string, unknown>;
    types: Record<string, ReadonlyArray<{ name: string; type: string }>>;
    primaryType: string;
    message: Record<string, unknown>;
  };
  startTimestamp: number;
}

/** Phase 1 of `userDecrypt` — no wallet signature yet. Generates the
 *  ephemeral keypair and builds the EIP-712 envelope. Runs inside the
 *  worker in production (heavy WASM init lives here), or in-process under
 *  the test seam. */
export async function runDecryptPrepare({
  contractAddress,
  network,
  chainId,
  durationDays,
}: {
  contractAddress: `0x${string}`;
  network: FheNetwork;
  chainId: number;
  durationDays: number;
}): Promise<DecryptPrepareResult> {
  const instance = await getFhevmInstance({ network, chainId });
  const { publicKey, privateKey } = instance.generateKeypair();
  const startTimestamp = Math.floor(Date.now() / 1000);
  const eip712 = instance.createEIP712(publicKey, [contractAddress], startTimestamp, durationDays);
  return {
    publicKey,
    privateKey,
    eip712: eip712 as unknown as DecryptPrepareResult["eip712"],
    startTimestamp,
  };
}

/** Phase 2 of `userDecrypt` — after the wallet has signed. Forwards the
 *  signature + ephemeral keypair to the relayer and normalises the result
 *  to a 16-byte AES key. Reuses the memoised instance from
 *  `runDecryptPrepare`. */
export async function runDecryptFinish({
  handle,
  contractAddress,
  publicKey,
  privateKey,
  signature,
  wallet,
  startTimestamp,
  durationDays,
  network,
  chainId,
}: {
  handle: `0x${string}`;
  contractAddress: `0x${string}`;
  publicKey: string;
  privateKey: string;
  signature: `0x${string}`;
  wallet: `0x${string}`;
  startTimestamp: number;
  durationDays: number;
  network: FheNetwork;
  chainId: number;
}): Promise<Uint8Array> {
  // Canonicalize to EIP-55 at the SDK boundary. The relayer SDK's bundled
  // ethers `getAddress` throws "bad address checksum" on a mixed-case but
  // mis-checksummed address; viem's `getAddress` repairs any valid-hex
  // casing to canonical EIP-55. Reachable directly from the worker client,
  // so guard here too (no-op when already canonical).
  const c = getAddress(contractAddress);
  const w = getAddress(wallet);
  const instance = await getFhevmInstance({ network, chainId });
  const results = (await instance.userDecrypt(
    [{ handle, contractAddress: c }],
    privateKey,
    publicKey,
    signature,
    [c],
    w,
    startTimestamp,
    durationDays,
  )) as Record<string, bigint | boolean | `0x${string}`>;

  // The relayer keys results by handle. SDK casing isn't documented; try
  // exact + lowercase, fall back to the only value (we only submitted one).
  const direct = results[handle] ?? results[handle.toLowerCase()];
  const raw = direct ?? Object.values(results)[0];
  if (raw === undefined) {
    throw new Error("userDecrypt returned no results for handle");
  }
  return decryptResultToKey16(raw);
}

/** Decrypt an on-chain FHE handle back to the 16-byte AES key. The wallet
 *  prompted here is the M4 ACL recipient (the publisher's resolved wallet);
 *  one MetaMask typed-data signature is required per call.
 *
 *  Split across the worker boundary: phases 1 (`decrypt-prepare`) and 3
 *  (`decrypt-finish`) run the heavy SDK in the worker, while phase 2 — the
 *  EIP-712 signature — must happen on the main thread (the wallet lives
 *  there). The instance is memoised per chainId inside the worker, so both
 *  worker calls share it. */
export async function userDecrypt({
  handle,
  contractAddress,
  wallet,
  signTypedData,
  network,
  chainId,
  durationDays = DEFAULT_DURATION_DAYS,
}: {
  handle: `0x${string}`;
  contractAddress: `0x${string}`;
  wallet: `0x${string}`;
  signTypedData: FheSignTypedDataFn;
  network: FheNetwork;
  chainId: number;
  durationDays?: number;
}): Promise<Uint8Array> {
  assertFheWritesEnabled(chainId);

  // Normalize to canonical EIP-55 before any value crosses into the relayer
  // SDK (whose bundled ethers `getAddress` rejects mis-checksummed mixed
  // case with "bad address checksum"). viem's `getAddress` accepts any-case
  // valid hex and emits canonical EIP-55, repairing the input. The wallet
  // `address` from `useWallet()` can be lowercased (provider account-switch
  // path) or non-canonical (some injected providers).
  const w = getAddress(wallet);
  const c = getAddress(contractAddress);

  const prep = fheWorkerAvailable()
    ? await callFheWorker<DecryptPrepareResult>("decrypt-prepare", {
        contractAddress: c,
        network,
        chainId,
        durationDays,
      })
    : await runDecryptPrepare({ contractAddress: c, network, chainId, durationDays });

  // viem rebuilds EIP712Domain from the `domain` shape; passing the SDK's
  // EIP712Domain entry alongside the message-type causes a duplicate-domain
  // collision. Strip it before forwarding to the signer.
  const { EIP712Domain: _omit, ...messageTypes } = prep.eip712.types;

  const signature = await signTypedData({
    account: w,
    domain: prep.eip712.domain,
    types: messageTypes,
    primaryType: prep.eip712.primaryType,
    message: prep.eip712.message,
  });

  const finishArgs = {
    handle,
    contractAddress: c,
    publicKey: prep.publicKey,
    privateKey: prep.privateKey,
    signature,
    wallet: w,
    startTimestamp: prep.startTimestamp,
    durationDays,
    network,
    chainId,
  };

  return fheWorkerAvailable()
    ? await callFheWorker<Uint8Array>("decrypt-finish", finishArgs)
    : await runDecryptFinish(finishArgs);
}
