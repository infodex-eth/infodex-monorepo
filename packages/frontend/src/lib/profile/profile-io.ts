// Publisher profile write path (M23.10): burner-signed manifest upload + the
// EOA-direct `setProfileManifest` pointer write.
//
// Two tiers, deliberately split (mirrors the dispute flow's "artifact upload via
// burner, on-chain write wallet-direct"):
//   - `uploadProfileManifest` signs ONE ANS-104 JSON data item with the burner
//     (reusing the lower-level `signSingleDataItem`, NOT the listing's 4-item
//     `buildSignedBundle`) and POSTs it via `uploadDataItem`. A text profile is
//     far under Turbo's ~100 KiB free tier, so it needs no balance / no funding
//     popup — `getCost` returns 0 winc; a non-zero cost is treated as "profile
//     too large" and surfaced rather than silently triggering a wallet top-up.
//   - `setProfileManifestWrite` writes the resulting `bytes32` id with the
//     connected wallet, EOA-DIRECT (`account` + `chain`), copying
//     `withdrawFromEscrow`'s shape. `setProfileManifest` is `msg.sender`-keyed
//     and public (M23.1), so it is NOT proxy/burner-routed (contrast
//     `createListing`). Passing `zeroHash` clears the pointer.

import type { Hex } from "viem";

import { FHEListingsGate } from "@/contracts";
import { PRIMARY_ARWEAVE_GATEWAY } from "@/lib/arweave/gateways";
import type { Burner } from "@/lib/burner";
import { getCost, signSingleDataItem, uploadDataItem } from "@/lib/publish";
import type { PurchaseWriteDeps } from "@/lib/purchase/buy";

import { profileManifestToBytes, type ProfileManifest } from "./manifest";

/** Upload only needs the burner (signer + Turbo key) and the chain — no wallet
 *  client or public client, because a sub-free-tier profile is never funded. */
export interface ProfileUploadDeps {
  readonly burner: Burner;
  readonly chainId: number;
}

export type ProfileUploadPhase = "signing" | "uploading";

/** Sign + upload the profile manifest as a single ANS-104 JSON data item via the
 *  burner's Turbo balance, returning its `bytes32` id (the value written by
 *  `setProfileManifestWrite`). Throws if the manifest somehow exceeds the free
 *  tier — a text profile never should, and silently funding would add an
 *  unexpected wallet popup. */
export async function uploadProfileManifest(
  manifest: ProfileManifest,
  deps: ProfileUploadDeps,
  onPhase: (p: ProfileUploadPhase) => void = () => undefined
): Promise<{ manifestId: Hex }> {
  onPhase("signing");
  const item = await signSingleDataItem({
    signer: deps.burner.ethereumSigner,
    data: profileManifestToBytes(manifest),
    contentType: "application/json",
  });

  const { winc } = await getCost({
    items: [{ byteCount: item.byteCount }],
    burnerPrivateKeyHex: deps.burner.privateKeyHex,
    chainId: deps.chainId,
  });
  if (winc > 0n) {
    throw new Error(
      "Profile is too large for the free upload tier — shorten the bio or remove some links."
    );
  }

  onPhase("uploading");
  await uploadDataItem({ signedBytes: item.signedBytes });
  return { manifestId: item.idHex };
}

/** Sign + upload a single profile image (avatar/backdrop) as one ANS-104 data
 *  item via the burner's Turbo balance, returning its bare id + an
 *  `https://arweave.net/<id>` URL. Same free-tier contract as
 *  `uploadProfileManifest`: the bytes are pre-compressed to fit Turbo's free
 *  gate (`compressImage`), so `getCost` must return 0 winc — a non-zero cost
 *  means compression overshot, and we throw rather than silently funding (which
 *  would add an unexpected wallet popup). The caller persists the returned id to
 *  `pending-profile-images` for crash-durability the instant this resolves. */
export async function uploadProfileImage(
  bytes: Uint8Array,
  contentType: string,
  deps: ProfileUploadDeps,
  onPhase: (p: ProfileUploadPhase) => void = () => undefined
): Promise<{ id: string; url: string }> {
  onPhase("signing");
  const item = await signSingleDataItem({
    signer: deps.burner.ethereumSigner,
    data: bytes,
    contentType,
  });

  const { winc } = await getCost({
    items: [{ byteCount: item.byteCount }],
    burnerPrivateKeyHex: deps.burner.privateKeyHex,
    chainId: deps.chainId,
  });
  if (winc > 0n) {
    throw new Error(
      "That image is too large for the free upload tier — pick a smaller image."
    );
  }

  onPhase("uploading");
  const { id } = await uploadDataItem({ signedBytes: item.signedBytes });
  return { id, url: `${PRIMARY_ARWEAVE_GATEWAY}/${id}` };
}

/** Point the publisher's on-chain profile at `manifestId` (or `zeroHash` to
 *  clear it). WALLET-DIRECT — `setProfileManifest` is `msg.sender`-keyed and
 *  public, so the call comes straight from the connected EOA (`account` +
 *  `chain`), never a `BurnerProxy`/`executeBatch`. Mirrors `withdrawFromEscrow`. */
export async function setProfileManifestWrite(
  manifestId: Hex,
  deps: PurchaseWriteDeps
): Promise<{ txHash: Hex }> {
  const txHash = await deps.walletClient.writeContract({
    address: FHEListingsGate.address,
    abi: FHEListingsGate.abi,
    functionName: "setProfileManifest",
    args: [manifestId],
    account: deps.walletAddr,
    chain: deps.walletChain,
  });
  await deps.publicClient.waitForTransactionReceipt({ hash: txHash });
  return { txHash };
}
