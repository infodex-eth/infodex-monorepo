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

import { AES_KEY_BYTES } from "./aes";
import { getFhevmInstance, type FheNetwork } from "./fhe";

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

/** Decrypt an on-chain FHE handle back to the 16-byte AES key. The wallet
 *  prompted here is the M4 ACL recipient (the publisher's resolved wallet);
 *  one MetaMask typed-data signature is required per call. */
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
  const instance = await getFhevmInstance({ network, chainId });
  const { publicKey, privateKey } = instance.generateKeypair();
  const startTimestamp = Math.floor(Date.now() / 1000);
  const eip712 = instance.createEIP712(
    publicKey,
    [contractAddress],
    startTimestamp,
    durationDays,
  );

  // viem rebuilds EIP712Domain from the `domain` shape; passing the SDK's
  // EIP712Domain entry alongside the message-type causes a duplicate-domain
  // collision. Strip it before forwarding to the signer.
  const allTypes = eip712.types as unknown as Record<
    string,
    ReadonlyArray<{ name: string; type: string }>
  >;
  const { EIP712Domain: _omit, ...messageTypes } = allTypes;

  const signature = await signTypedData({
    account: wallet,
    domain: eip712.domain as unknown as Record<string, unknown>,
    types: messageTypes,
    primaryType: eip712.primaryType,
    message: eip712.message as unknown as Record<string, unknown>,
  });

  const results = (await instance.userDecrypt(
    [{ handle, contractAddress }],
    privateKey,
    publicKey,
    signature,
    [contractAddress],
    wallet,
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
