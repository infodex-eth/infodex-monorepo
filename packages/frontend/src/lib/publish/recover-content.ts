// Re-list content recovery — reconstruct a previous listing's decrypted
// private file so the re-list form can pre-fill it instead of forcing a
// manual re-upload.
//
// The public markdown is plaintext on Arweave (`fetchPublicMd`) and needs
// no prompt — the modal fetches it directly. The private file is
// AES-128-GCM encrypted; recovering it needs the AES key, which only the
// publisher wallet can `userDecrypt` from the on-chain FHE handle (one
// wallet signature). The recovered plaintext lives only in memory and is
// re-encrypted under a FRESH key/IV/handle/manifest when the re-list
// publishes (`runPreflight`), so nothing is reused — re-listing recovered
// content is structurally identical to a brand-new publish.

import { FHEListingsGate } from "@/contracts";
import { fetchPrivateEnc } from "@/lib/arweave/fetch";
import { rpcUrlsFor } from "@/lib/chain-config";
import { decryptPrivate } from "./aes";
import { stripFileHeader, type RecoveredFile } from "./file-metadata";
import type { FheNetwork } from "./fhe";
import { userDecrypt, type FheSignTypedDataFn } from "./fhe-recover";

export type RecoverPrivatePhase = "awaiting-signature" | "fetching" | "decrypting";

export interface RecoverPrivateFileArgs {
  /** On-chain FHE handle for the AES key (`Listing.keyCt`). */
  keyCt: `0x${string}`;
  /** On-chain manifest id (`Listing.manifestId`) the `private.enc` lives under. */
  manifestId: `0x${string}`;
  /** Connected publisher wallet — must be the FHE ACL recipient. */
  walletAddr: `0x${string}`;
  /** Main-thread typed-data signer (viem `walletClient.signTypedData`). */
  signTypedData: FheSignTypedDataFn;
  chainId: number;
  /** Defaults to the chain's first RPC URL. */
  network?: FheNetwork;
  onPhase?: (phase: RecoverPrivatePhase) => void;
}

/** Recover + decrypt a previous listing's private file, returning the file bytes
 *  plus its recovered name/MIME (M25.1: stripped from the plaintext metadata
 *  header; both undefined for legacy headerless listings). Costs one wallet
 *  signature (the `userDecrypt`). Throws if the signature is declined, the
 *  gateway is unreachable, or the blob fails its GCM integrity check. The
 *  recovered key is zeroed before returning. */
export async function recoverPrivateFile({
  keyCt,
  manifestId,
  walletAddr,
  signTypedData,
  chainId,
  network,
  onPhase,
}: RecoverPrivateFileArgs): Promise<RecoveredFile> {
  onPhase?.("awaiting-signature");
  const key = await userDecrypt({
    handle: keyCt,
    contractAddress: FHEListingsGate.address as `0x${string}`,
    wallet: walletAddr,
    signTypedData,
    network: network ?? rpcUrlsFor(chainId)[0],
    chainId,
  });
  try {
    onPhase?.("fetching");
    const blob = await fetchPrivateEnc(manifestId);
    onPhase?.("decrypting");
    const plaintext = await decryptPrivate({ key, blob });
    return stripFileHeader(plaintext);
  } finally {
    key.fill(0);
  }
}
