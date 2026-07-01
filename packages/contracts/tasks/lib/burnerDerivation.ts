import { hkdfSync } from "node:crypto";
import { Wallet } from "ethers";
import type { Provider, TypedDataDomain, TypedDataField } from "ethers";

/// Node-side parity copy of the app's deterministic burner derivation
/// (JuryWiring deliverable 3): a fixed EIP-712 typed-data signature is
/// HKDF-extracted into a 32-byte master, from which the burner secp256k1 key
/// is HKDF-expanded. Mirrors `packages/frontend/src/lib/burner/master-key.ts`
/// + `burner-signer.ts` byte-for-byte — `test/BurnerDerivationParity.ts`
/// pins the frontend's frozen vectors (and a viem-signed full-chain vector)
/// so the two derivations can never drift silently. A drift would resolve a
/// DIFFERENT burner for the same voter wallet and double-onboard it
/// (`BurnerRegistry` has no wallet→burner reverse lookup).
///
/// Determinism: EIP-712 hashing is canonical for this payload, and both
/// ethers v6 and viem sign with RFC-6979 deterministic ECDSA, so the same
/// `{voter key, chainId}` always yields the same signature → master → burner
/// across the app, the e2e suite, and these tasks — zero persisted state.

/// EIP-712 domain (`master-key.ts` `eip712Domain`). `chainId` binds the
/// master to a single chain so per-chain burners are isolated.
export function burnerEip712Domain(chainId: bigint | number): TypedDataDomain {
  return { name: "infodex", version: "1", chainId };
}

/// EIP-712 types — single struct `Burner { string purpose }`.
export const BURNER_EIP712_TYPES: Record<string, TypedDataField[]> = {
  Burner: [{ name: "purpose", type: "string" }],
};

/// EIP-712 message. Fixed so the signature is deterministic per wallet.
export const BURNER_EIP712_MESSAGE = { purpose: "Derive infodex burner key" };

/// Minimal signer surface — `ethers.Wallet` and `HardhatEthersSigner` both
/// expose this shape.
export interface TypedDataSigner {
  signTypedData(
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string>;
}

/// HKDF-extract the 32-byte master from the wallet's derivation signature.
/// Parity copy of `master-key.ts` `masterFromSignature` (salt
/// "infodex-master-v1", info "master") on Node's built-in HKDF-SHA256.
export function masterFromSignature(signature: string): Uint8Array {
  const sigBytes = Buffer.from(signature.replace(/^0x/, ""), "hex");
  return new Uint8Array(
    hkdfSync("sha256", sigBytes, Buffer.from("infodex-master-v1"), Buffer.from("master"), 32),
  );
}

/// HKDF-expand the burner private key from the master. Parity copy of
/// `burner-signer.ts` `deriveBurnerPrivateKey` (no salt → RFC 5869 zero-salt,
/// info "burner-v1").
export function burnerKeyFromMaster(master: Uint8Array): string {
  const key = hkdfSync(
    "sha256",
    Buffer.from(master),
    Buffer.alloc(0),
    Buffer.from("burner-v1"),
    32,
  );
  return "0x" + Buffer.from(key).toString("hex");
}

/// Collect the voter's deterministic derivation signature for `chainId`.
export async function signBurnerDerivation(
  voter: TypedDataSigner,
  chainId: bigint | number,
): Promise<string> {
  return voter.signTypedData(
    burnerEip712Domain(chainId),
    BURNER_EIP712_TYPES,
    BURNER_EIP712_MESSAGE,
  );
}

/// Derive the voter's burner wallet exactly as the app does. Re-running for
/// the same `{voter, chainId}` always resolves the same burner, so tasks can
/// check `BurnerRegistry.burnerOwner(burner)` / proxy code and skip
/// already-onboarded voters.
export async function deriveBurnerWallet(
  voter: TypedDataSigner,
  chainId: bigint | number,
  provider?: Provider | null,
): Promise<Wallet> {
  const signature = await signBurnerDerivation(voter, chainId);
  return new Wallet(burnerKeyFromMaster(masterFromSignature(signature)), provider);
}
