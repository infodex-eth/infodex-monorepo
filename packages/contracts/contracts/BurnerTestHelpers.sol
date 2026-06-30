// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {BurnerProxy} from "./BurnerProxy.sol";
import {BurnerRegistry} from "./BurnerRegistry.sol";

/// @title BurnerTestHelpers
///
/// @notice Auxiliary contracts used only by `test/Burner.ts` to exercise edge
///         cases of `BurnerRegistry` and `BurnerProxy`. They live in
///         production contracts/ rather than in test/ so that Hardhat compiles
///         them into the standard artifact set; no production code depends on
///         them.

/// @notice A contract that rejects any incoming ETH. Used in place of a
///         "burner EOA" to simulate the case where `BurnerRegistry.
///         fundAndRegister`'s value-forward step fails.
contract EthRejector {
    error RejectsEth();

    receive() external payable {
        revert RejectsEth();
    }
}

/// @notice Re-entrancy attacker. When invoked through
///         `BurnerProxy.executeBatch`, attempts to call back into the proxy's
///         `executeBatch` a second time. Because the proxy is gated on
///         `msg.sender == burner`, the re-entry should revert with
///         `NotBurner` (the proxy's `msg.sender` in the reentry is the
///         attacker's address, not the burner). The test verifies that the
///         attacker cannot escalate beyond what the burner already authorised.
contract ReentrancyAttacker {
    /// @notice Number of times `attack` was successfully entered. Public so
    ///         the test can confirm the entry count after the (expected)
    ///         outer revert.
    uint256 public entryCount;

    /// @notice Target proxy to re-enter.
    BurnerProxy public immutable proxy;

    constructor(BurnerProxy _proxy) {
        proxy = _proxy;
    }

    /// @notice Called from inside `executeBatch`. The first invocation
    ///         attempts to re-enter `proxy.executeBatch` with an empty call
    ///         list, which should revert with `NotBurner` since `msg.sender`
    ///         is this attacker, not the burner.
    function attack() external payable {
        entryCount += 1;
        BurnerProxy.Call[] memory inner = new BurnerProxy.Call[](0);
        proxy.executeBatch(inner);
    }
}

/// @notice M26.0 (C1): a NON-canonical "burner proxy" used by `test/Burner.ts`
///         to exercise the unauthenticated-`_resolveWallet` impersonation hole.
///         It mimics `BurnerProxy.burner()` by returning an arbitrary,
///         constructor-set EOA (a victim publisher's / juror's burner read off
///         the public `BurnerRegistered` logs), but it is a plain contract
///         deployed at its OWN address — never the canonical CREATE2 address
///         `BurnerProxyFactory.predictProxyAddress(burnerEOA)`. `forward` lets
///         the attacker originate a call to the gate / court so the callee sees
///         `msg.sender == this` while `burner()` reports the victim's EOA.
///         Pre-fix this drains the victim's listing stake (`delistListing`) or
///         seizes a juror's ballot (`castVote`); post-fix both callees
///         authenticate the caller and revert `NotCanonicalProxy`.
contract ImpersonatorProxy {
    /// @notice The victim/juror burner EOA this proxy falsely claims to own.
    address public immutable burnerEOA;

    constructor(address _burnerEOA) {
        burnerEOA = _burnerEOA;
    }

    /// @notice Mirrors `BurnerProxy.burner()` — the self-reported burner that
    ///         `_resolveWallet` (pre-fix) trusts without authenticating the
    ///         caller as the canonical proxy.
    function burner() external view returns (address) {
        return burnerEOA;
    }

    /// @notice Forward an arbitrary call (e.g. `gate.delistListing` /
    ///         `court.castVote`) so the callee sees `msg.sender == this`.
    ///         Bubbles the inner revert data unchanged so a callee custom error
    ///         (`NotCanonicalProxy`) stays inspectable by the test.
    function forward(address target, bytes calldata data) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    /// @notice Accept the drained stake refund — `delistListing` refunds
    ///         `stakedWei` to `msg.sender` (the impersonator, pre-fix).
    receive() external payable {}
}
