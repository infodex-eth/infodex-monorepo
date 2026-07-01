// Off-chain CREATE2 prediction for `BurnerProxy` instances.
//
// `BurnerProxyFactory.predictProxyAddress(burnerEOA)` is the authoritative
// on-chain prediction (`contracts/BurnerProxyFactory.sol`); this module
// mirrors it in JS so the orchestrator (M11) can address the proxy before
// the factory has deployed it. The proxy address feeds:
//   - `FHE.fromExternal`'s input-proof binding (the FHE input must be
//     encrypted against the *predicted proxy*, never the burner or wallet
//     directly — see `src/lib/publish/fhe.ts`)
//   - the wallet-funded Turbo top-up destination
//   - the recovery path on a fresh device (the proxy address is a pure
//     function of the wallet + chainId via the burner derivation)
//
// Init-code-hash drift hazard: a recompile of `BurnerProxy.sol` — even
// with no source changes, just a Solidity version or optimizer bump —
// shifts the bytecode and therefore the CREATE2 address. If this constant
// lags, the orchestrator will FHE-encrypt against a non-existent proxy
// address; ACL on the AES key lands at a contract that does not exist,
// and the listing is permanently undecryptable.
//
// The drift guard lives in `predict-proxy-address.test.ts` — it reads the
// current artifact's bytecode at test time and asserts it byte-matches
// the constant below. Any recompile that shifts the bytecode breaks the
// build before it can ship to users.

import {
  getContractAddress,
  pad,
  type Address,
  type Hex,
} from "viem";

/// `BurnerProxy.creationCode` — the bytecode the factory CREATE2-deploys
/// before constructor arguments are appended. Pinned here so the
/// orchestrator's address prediction is a pure JS computation (no RPC
/// round-trip) and so the drift-guard test has a single source of truth
/// to compare against.
///
/// Must be regenerated whenever `BurnerProxy.sol` is recompiled — easiest
/// path: re-run `pnpm hardhat:compile` in `packages/contracts`, then copy
/// the `bytecode` field out of
/// `packages/contracts/artifacts/contracts/BurnerProxy.sol/BurnerProxy.json`.
/// The drift-guard test enforces this.
export const BURNER_PROXY_CREATION_CODE: Hex =
  "0x60a034606c57601f6102ff38819003918201601f19168301916001600160401b03831184841017607057808492602094604052833981010312606c57516001600160a01b0381168103606c5760805260405161027a90816100858239608051818181608f015261015d0152f35b5f80fd5b634e487b7160e01b5f52604160045260245ffdfe6080604052600436101561001a575b3615610018575f80fd5b005b5f3560e01c806327810b6e14610143576334fcd5be0361000e57602036600319011261013f5760043567ffffffffffffffff811161013f573660238201121561013f57806004013567ffffffffffffffff811161013f576024820191602436918360051b01011161013f576001600160a01b037f0000000000000000000000000000000000000000000000000000000000000000163303610130575f5b8181106100c057005b5f806100d56100d0848688610186565b6101bc565b60206100e2858789610186565b01356100fc6100f286888a610186565b60408101906101d0565b919061010d60405180948193610203565b03925af1610119610224565b901561012857506001016100b7565b602081519101fd5b63f019b1af60e01b5f5260045ffd5b5f80fd5b3461013f575f36600319011261013f576001600160a01b037f00000000000000000000000000000000000000000000000000000000000000001660805260206080f35b91908110156101a85760051b81013590605e198136030182121561013f570190565b634e487b7160e01b5f52603260045260245ffd5b356001600160a01b038116810361013f5790565b903590601e198136030182121561013f570180359067ffffffffffffffff821161013f5760200191813603831361013f57565b908092918237015f815290565b634e487b7160e01b5f52604160045260245ffd5b3d15610275573d9067ffffffffffffffff82116102705760405191601f8101601f19908116603f0116830167ffffffffffffffff8111848210176102705760405282523d5f602084013e565b610210565b60609056";

/// Build the full CREATE2 init code (creation bytecode plus the
/// ABI-encoded `_burner` constructor argument). Exposed so callers that
/// want to compute the init-code hash directly (e.g. for a CREATE3-style
/// salt derivation later) do not need to reach back into viem.
export function burnerProxyInitCode(burnerEOA: Address): Hex {
  // `abi.encode(address)` left-zero-pads the 20-byte address to 32 bytes
  // and emits it as a single dynamic-free word — matching exactly what
  // `BurnerProxyFactory.sol` appends to `type(BurnerProxy).creationCode`.
  const encodedBurner = pad(burnerEOA, { size: 32 });
  return (BURNER_PROXY_CREATION_CODE + encodedBurner.slice(2)) as Hex;
}

/// Salt mirrors `bytes32(uint256(uint160(burnerEOA)))` from Solidity —
/// the burner address left-zero-padded to 32 bytes. Exported as a
/// standalone function so test fixtures can pin the value independently
/// of the rest of the prediction pipeline.
export function burnerProxySalt(burnerEOA: Address): Hex {
  return pad(burnerEOA, { size: 32 });
}

/// Predict the CREATE2 address of `BurnerProxy(burnerEOA)` as deployed by
/// `factoryAddress`. Pure function: no RPC, no state. The orchestrator
/// resolves `factoryAddress` from `contracts.ts` and `burnerEOA` from
/// `deriveBurner({master}).address`. Returns the checksummed address
/// viem produces (EIP-55).
export function predictProxyAddress({
  burnerEOA,
  factoryAddress,
}: {
  burnerEOA: Address;
  factoryAddress: Address;
}): Address {
  return getContractAddress({
    opcode: "CREATE2",
    from: factoryAddress,
    salt: burnerProxySalt(burnerEOA),
    bytecode: burnerProxyInitCode(burnerEOA),
  });
}
