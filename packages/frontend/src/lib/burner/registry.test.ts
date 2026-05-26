// Pin the byte-shape of the M12 calldata builders. Each function maps to a
// concrete Solidity selector + ABI-encoded argument layout; round-tripping
// through `decodeFunctionData` catches both selector drift (e.g. someone
// renames `fundAndRegister`) and argument-shape drift (e.g. someone adds a
// parameter without updating the encoder).

import { describe, expect, it } from "vitest";
import {
  decodeFunctionData,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";

import { BurnerProxy, BurnerProxyFactory, BurnerRegistry } from "@/contracts";

import {
  encodeExecuteBatch,
  encodeFactoryDeployProxy,
  encodeFundAndRegister,
  type ProxyCall,
} from "./registry";

const BURNER_EOA: Address = "0x1111111111111111111111111111111111111111";
const PROXY_ADDR: Address = "0x2222222222222222222222222222222222222222";
const GATE_ADDR: Address = "0x3333333333333333333333333333333333333333";
const SIG: Hex = `0x${"ab".repeat(65)}` as Hex;

describe("encodeFundAndRegister", () => {
  it("emits the fundAndRegister(address,bytes) selector + args", () => {
    const calldata = encodeFundAndRegister({ burnerEOA: BURNER_EOA, sig: SIG });

    const expectedSelector = toFunctionSelector(
      "function fundAndRegister(address burnerEOA, bytes sig)"
    );
    expect(calldata.slice(0, 10)).toBe(expectedSelector);

    const decoded = decodeFunctionData({ abi: BurnerRegistry.abi, data: calldata });
    expect(decoded.functionName).toBe("fundAndRegister");
    expect(decoded.args).toEqual([BURNER_EOA, SIG]);
  });

  it("is pure — same inputs produce byte-identical output across calls", () => {
    const a = encodeFundAndRegister({ burnerEOA: BURNER_EOA, sig: SIG });
    const b = encodeFundAndRegister({ burnerEOA: BURNER_EOA, sig: SIG });
    expect(a).toBe(b);
  });
});

describe("encodeFactoryDeployProxy", () => {
  it("emits the deployProxy(address) selector + arg", () => {
    const calldata = encodeFactoryDeployProxy({ burnerEOA: BURNER_EOA });

    const expectedSelector = toFunctionSelector(
      "function deployProxy(address burnerEOA)"
    );
    expect(calldata.slice(0, 10)).toBe(expectedSelector);

    const decoded = decodeFunctionData({ abi: BurnerProxyFactory.abi, data: calldata });
    expect(decoded.functionName).toBe("deployProxy");
    expect(decoded.args).toEqual([BURNER_EOA]);
  });
});

describe("encodeExecuteBatch", () => {
  it("emits the executeBatch((address,uint256,bytes)[]) selector + tuple-array arg", () => {
    const calls: ProxyCall[] = [
      { to: GATE_ADDR, value: 1_000_000_000_000_000_000n, data: "0xdeadbeef" },
    ];
    const calldata = encodeExecuteBatch({ calls });

    const expectedSelector = toFunctionSelector(
      "function executeBatch((address to, uint256 value, bytes data)[] calls)"
    );
    expect(calldata.slice(0, 10)).toBe(expectedSelector);

    const decoded = decodeFunctionData({ abi: BurnerProxy.abi, data: calldata });
    expect(decoded.functionName).toBe("executeBatch");
    expect(decoded.args).toEqual([
      [{ to: GATE_ADDR, value: 1_000_000_000_000_000_000n, data: "0xdeadbeef" }],
    ]);
  });

  it("accepts the publish-flow's one-element Call[] shape — preserved as a forward-compat hook", () => {
    const calls: ProxyCall[] = [
      { to: PROXY_ADDR, value: 0n, data: "0x" },
    ];
    const calldata = encodeExecuteBatch({ calls });
    const decoded = decodeFunctionData({ abi: BurnerProxy.abi, data: calldata });
    expect((decoded.args[0] as readonly unknown[]).length).toBe(1);
  });

  it("encodes multi-element Call[] for forward-compat (e.g. future delist+relist)", () => {
    const calls: ProxyCall[] = [
      { to: GATE_ADDR, value: 0n, data: "0xaa" },
      { to: PROXY_ADDR, value: 5n, data: "0xbb" },
    ];
    const calldata = encodeExecuteBatch({ calls });
    const decoded = decodeFunctionData({ abi: BurnerProxy.abi, data: calldata });
    expect((decoded.args[0] as readonly unknown[]).length).toBe(2);
  });
});
