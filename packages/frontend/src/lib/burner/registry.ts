// Calldata builders for the M12 on-chain commit phase.
//
// The orchestrator (`commitListing` in `src/lib/publish/use-publish-flow.ts`)
// composes these into the four-tx (first-listing) / three-tx (subsequent)
// commit shape. Each builder is a pure encoder — no RPC, no chain — so the
// orchestrator can pre-compute every byte before broadcasting and unit tests
// can pin the wire format without spinning a chain.
//
// `predictProxyAddress` is re-exported here so consumers have a single barrel
// entry point for everything registry-shaped.

import { encodeFunctionData, type Address, type Hex } from "viem";

import { BurnerProxy, BurnerProxyFactory, BurnerRegistry } from "@/contracts";

export {
  BURNER_PROXY_CREATION_CODE,
  burnerProxyInitCode,
  burnerProxySalt,
  predictProxyAddress,
} from "./predict-proxy-address";

/** Single inner call inside `BurnerProxy.executeBatch(Call[])`. */
export interface ProxyCall {
  readonly to: Address;
  readonly value: bigint;
  readonly data: Hex;
}

/** ABI calldata for `BurnerRegistry.fundAndRegister(burnerEOA, sig)` — the
 *  sig-gated wallet step that registers the burner and forwards `msg.value`
 *  on the first listing. M3.1 sig-gated shape; `sig` is the M11
 *  step-8 `signRegisterBurner` output. */
export function encodeFundAndRegister({
  burnerEOA,
  sig,
}: {
  burnerEOA: Address;
  sig: Hex;
}): Hex {
  return encodeFunctionData({
    abi: BurnerRegistry.abi,
    functionName: "fundAndRegister",
    args: [burnerEOA, sig],
  });
}

/** ABI calldata for `BurnerProxyFactory.deployProxy(burnerEOA)`. The factory
 *  is permissionless; the proxy's controlling burner is sealed by the
 *  constructor-arg-derived CREATE2 address, so the broadcasting EOA does not
 *  have to be the burner — the burner pays gas only because the simpler path
 *  is to have `fundAndRegister` forward enough value for the burner to call
 *  `deployProxy` itself (M3 carry-forward note). */
export function encodeFactoryDeployProxy({
  burnerEOA,
}: {
  burnerEOA: Address;
}): Hex {
  return encodeFunctionData({
    abi: BurnerProxyFactory.abi,
    functionName: "deployProxy",
    args: [burnerEOA],
  });
}

/** ABI calldata for `BurnerProxy.executeBatch(Call[])`. The publish flow
 *  always passes a one-element `Call[]` — the spec doc preserves the array
 *  shape as a forward-compat hook, not because the publish flow batches
 *  anything (see frontend spec doc §"Burner contracts" and M7 §"Why not
 *  bundled" for why the Turbo top-up cannot ride inside this call). */
export function encodeExecuteBatch({
  calls,
}: {
  calls: readonly ProxyCall[];
}): Hex {
  return encodeFunctionData({
    abi: BurnerProxy.abi,
    functionName: "executeBatch",
    args: [calls.map((c) => ({ to: c.to, value: c.value, data: c.data }))],
  });
}
