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
// M26.1: regenerated after the `InfoDEX → infodex` EIP-712 domain-name rename
// (the derivation domain `name` flipped, so these three domain-dependent vectors
// moved). Recomputed via the frontend viem path (viem `privateKeyToAccount`
// `signTypedData` → `masterFromSignature` → HKDF `deriveBurnerPrivateKey`); the
// node/ethers path below is asserted byte-identical to them, so a green run is
// the frontend↔contract determinism proof (NOT assumed green). The two HKDF
// fixtures above are domain-independent (salt `infodex-master-v1` unchanged).
const VIEM_SIGNATURE =
  "0xff61090f16be78db2cf267faeb91f7316f85afb6a53b72058f31ee2c03f8a6b5302fff0cc87cd40f59538c03c994009938b15d2e87b9bde8a1e4813d6542ef031b";
const VIEM_BURNER_KEY = "0xa5e086c381f5cd8fda31d21744cd18414d05ca5fd824b9d53198dc681e9600aa";
const VIEM_BURNER_ADDRESS = "0x9E9dD15f7F7f0593ED4D9D8dC02905dF0b04b18a";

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
