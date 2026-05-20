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
  "0x60a034606c57601f61033338819003918201601f19168301916001600160401b03831184841017607057808492602094604052833981010312606c57516001600160a01b0381168103606c576080526040516102ae90816100858239608051818181609c01526101770152f35b5f80fd5b634e487b7160e01b5f52604160045260245ffdfe6080604052600436101561001a575b3615610018575f80fd5b005b5f3560e01c806327810b6e14610150576334fcd5be0361000e57602036600319011261014c5760043567ffffffffffffffff811161014c573660238201121561014c57806004013567ffffffffffffffff811161014c576024820191602436918360051b01011161014c5773ffffffffffffffffffffffffffffffffffffffff7f000000000000000000000000000000000000000000000000000000000000000016330361013d575f5b8181106100cd57005b5f806100e26100dd8486886101a0565b6101d6565b60206100ef8587896101a0565b01356101096100ff86888a6101a0565b60408101906101f7565b919061011a6040518094819361022a565b03925af161012661024b565b901561013557506001016100c4565b602081519101fd5b63f019b1af60e01b5f5260045ffd5b5f80fd5b3461014c575f36600319011261014c5773ffffffffffffffffffffffffffffffffffffffff7f00000000000000000000000000000000000000000000000000000000000000001660805260206080f35b91908110156101c25760051b81013590605e198136030182121561014c570190565b634e487b7160e01b5f52603260045260245ffd5b3573ffffffffffffffffffffffffffffffffffffffff8116810361014c5790565b903590601e198136030182121561014c570180359067ffffffffffffffff821161014c5760200191813603831361014c57565b908092918237015f815290565b634e487b7160e01b5f52604160045260245ffd5b3d1561029c573d9067ffffffffffffffff82116102975760405191601f8101601f19908116603f0116830167ffffffffffffffff8111848210176102975760405282523d5f602084013e565b610237565b60609056fea164736f6c634300081b000a";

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
