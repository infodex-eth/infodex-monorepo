// SPDX-License-Identifier: BSD-3-Clause-Clear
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
