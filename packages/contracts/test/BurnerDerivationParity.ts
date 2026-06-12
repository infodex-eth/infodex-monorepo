import { expect } from "chai";
import { Wallet, hexlify } from "ethers";
import {
  burnerKeyFromMaster,
  deriveBurnerWallet,
  masterFromSignature,
  signBurnerDerivation,
} from "../tasks/lib/burnerDerivation";

/// JuryWiring deliverable 3 — parity assertions for the node-side burner
/// derivation in `tasks/lib/burnerDerivation.ts` against the app's modules.
///
/// The first two vectors are FROZEN copies from the frontend's own suites
/// (`src/lib/burner/master-key.test.ts` / `burner-signer.test.ts`); the
/// frontend pins them as identity-critical ("changing this invalidates every
/// existing burner"), so they only move together with a deliberate
/// derivation rotation. The full-chain vector was produced once by running
/// the actual frontend modules (viem `signTypedData` → `masterFromSignature`
/// → `deriveBurner`) for voter key 0x0101…01 on chainId 11155111 — it proves
/// ethers' typed-data signing and Node's HKDF are byte-identical to the
/// viem/noble path, end to end. If any of these fail, `task:court-onboard` /
/// `task:arbitrate` would resolve different burners than the app and the
/// M16.4 e2e — fix the drift, never the vector.

/// `master-key.test.ts` FIXED_SIGNATURE (r=0x11…, s=0x22…, v=27).
const MASTER_FIXTURE_SIGNATURE = "0x" + "11".repeat(32) + "22".repeat(32) + "1b";
/// `master-key.test.ts` frozen HKDF vector for the signature above.
const MASTER_FIXTURE_OUT = "0x0e2c04d93d523eeb59602137ab08d87b7b3f3603bf347d379fab5b312d83f71e";

/// `burner-signer.test.ts` FIXED_MASTER (0xab × 32).
const BURNER_FIXTURE_MASTER = Buffer.alloc(32, 0xab);
/// `burner-signer.test.ts` frozen HKDF vector for the master above.
const BURNER_FIXTURE_KEY = "0x4f96e4bde6e17162ad6d9fc9b96fa5ce81a838479eabb38bcf4c6fb56e45c43f";

/// Full-chain vector: voter key 0x0101…01, chainId 11155111, produced by the
/// frontend modules themselves.
const VOTER_KEY = "0x" + "01".repeat(32);
const VOTER_CHAIN_ID = 11155111;
const VIEM_SIGNATURE =
  "0xcbbf3a3cb5f8d115bae51f082308718ca0f0027c92d2b4de21fcd0f658b4e0b6" +
  "4f27a8f1d82f1d0f72d5d9b818365356d1d6722e966b233695d62481e8241f361c";
const VIEM_BURNER_KEY = "0x7a28dbf91685187250db30597af538789bfe1d009e2ac605e08dc8b11b710081";
const VIEM_BURNER_ADDRESS = "0x5ACe762bA560C959E6348aB83Fc553aC9ABe6DD7";

describe("BurnerDerivationParity", () => {
  it("masterFromSignature matches the frontend master-key.ts frozen vector", () => {
    expect(hexlify(masterFromSignature(MASTER_FIXTURE_SIGNATURE))).to.equal(MASTER_FIXTURE_OUT);
  });

  it("burnerKeyFromMaster matches the frontend burner-signer.ts frozen vector", () => {
    expect(burnerKeyFromMaster(new Uint8Array(BURNER_FIXTURE_MASTER))).to.equal(BURNER_FIXTURE_KEY);
  });

  it("ethers signTypedData is byte-identical to viem's for the derivation payload", async () => {
    const voter = new Wallet(VOTER_KEY);
    expect(await signBurnerDerivation(voter, VOTER_CHAIN_ID)).to.equal(VIEM_SIGNATURE);
  });

  it("derives the same burner wallet as the app for the same voter key", async () => {
    const burner = await deriveBurnerWallet(new Wallet(VOTER_KEY), VOTER_CHAIN_ID);
    expect(burner.privateKey).to.equal(VIEM_BURNER_KEY);
    expect(burner.address).to.equal(VIEM_BURNER_ADDRESS);
  });

  it("re-derivation is deterministic and chainId-scoped", async () => {
    const voter = new Wallet(VOTER_KEY);
    const again = await deriveBurnerWallet(voter, VOTER_CHAIN_ID);
    const otherChain = await deriveBurnerWallet(voter, 1);
    expect(again.address).to.equal(VIEM_BURNER_ADDRESS);
    expect(otherChain.address).to.not.equal(VIEM_BURNER_ADDRESS);
  });
});
