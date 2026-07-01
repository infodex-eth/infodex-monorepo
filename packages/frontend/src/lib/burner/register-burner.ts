// EIP-712 RegisterBurner signing for the publish flow's first-listing path.
//
// `BurnerRegistry.fundAndRegister(burnerEOA, sig)` requires `sig` to recover
// to `burnerEOA` over the EIP-712 payload `RegisterBurner({wallet})`. The
// burner is a software-held secp256k1 key (see `burner-signer.ts`), so it
// can produce this signature with no wallet prompt — the only wallet
// signature in the publish flow remains the master-derivation EIP-712 from
// `master-key.ts`.
//
// The domain mirrors the on-chain constructor `EIP712("infodex-BurnerRegistry",
// "1")`, with `verifyingContract` bound to the registry address resolved
// from `contracts.ts`. The M11 orchestrator persists the resulting
// signature to IDB alongside the rest of the commit-shape values so
// resume-after-crash on the first listing does not require re-derivation.
//
// Deterministic: viem's `signTypedData` on a `PrivateKeyAccount` uses RFC
// 6979, so the same `(burner, wallet, chainId, registryAddress)` tuple
// always produces the same signature byte-for-byte.

import type { Address, Hex } from "viem";

import type { Burner } from "./burner-signer";

/** EIP-712 domain name committed to in `BurnerRegistry`'s constructor. */
export const REGISTER_BURNER_DOMAIN_NAME = "infodex-BurnerRegistry";

/** EIP-712 domain version committed to in `BurnerRegistry`'s constructor. */
export const REGISTER_BURNER_DOMAIN_VERSION = "1";

/** EIP-712 primary type the registry checks against. */
export const REGISTER_BURNER_PRIMARY_TYPE = "RegisterBurner" as const;

/** EIP-712 type definition for the `RegisterBurner` struct. The single
 *  `wallet` field is the address being authorised to claim the burner. */
export const REGISTER_BURNER_TYPES = {
  RegisterBurner: [{ name: "wallet", type: "address" }],
} as const;

/** Produce the EIP-712 signature `BurnerRegistry.fundAndRegister` expects.
 *
 *  Inputs:
 *   - `burner`          The fully-derived burner whose private key signs.
 *   - `wallet`          The wallet that will own the burner registration —
 *                       must be `msg.sender` of the eventual `fundAndRegister`
 *                       call. The registry's recover-and-compare logic
 *                       reverts with `InvalidBurnerSignature` if the
 *                       signature was over any other address.
 *   - `registryAddress` Deployed `BurnerRegistry`. Binds the signature to
 *                       this exact registry; replay against a different
 *                       deployment of the same code recovers to the burner
 *                       but is rejected by `_hashTypedDataV4`'s domain
 *                       separator.
 *   - `chainId`         Binds the signature to a single chain. Replay
 *                       across chains (e.g. mainnet → Sepolia) is rejected
 *                       by the domain separator.
 *
 *  Returns a 65-byte `0x`-prefixed hex string suitable to pass straight
 *  to `fundAndRegister(burnerEOA, sig)`.
 */
export async function signRegisterBurner({
  burner,
  wallet,
  registryAddress,
  chainId,
}: {
  burner: Burner;
  wallet: Address;
  registryAddress: Address;
  chainId: number;
}): Promise<Hex> {
  return burner.account.signTypedData({
    domain: {
      name: REGISTER_BURNER_DOMAIN_NAME,
      version: REGISTER_BURNER_DOMAIN_VERSION,
      chainId,
      verifyingContract: registryAddress,
    },
    types: REGISTER_BURNER_TYPES,
    primaryType: REGISTER_BURNER_PRIMARY_TYPE,
    message: { wallet },
  });
}
