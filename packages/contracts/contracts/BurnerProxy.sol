// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

/// @title BurnerProxy
///
/// @notice Minimal forwarding proxy deployed once per burner EOA via
///         `CREATE2(deployer = burnerEOA, salt = burnerEOA, code =
///         BurnerProxy(burnerEOA).creationCode)`. The deterministic address
///         lets the dApp address the proxy off-chain before deployment, so
///         that the wallet-funded transaction can target it.
///
/// @dev    The proxy is the on-chain identity that calls
///         `FHEListingsGate.createListing` and `JurorCourt.castVote` from a
///         user's burner. Those callees resolve the underlying wallet via
///         `BurnerProxy(msg.sender).burner()` → `BurnerRegistry.burnerOwner`.
///
///         No reentrancy guard is required: the proxy holds no state beyond
///         the immutable `burner` and never reads from or writes to storage
///         during `executeBatch`. The only authorised caller is the burner
///         EOA itself, so a malicious downstream callee cannot re-enter
///         `executeBatch` directly (it would be `msg.sender == proxyAddr`,
///         which fails the `NotBurner` check).
contract BurnerProxy {
    /// @notice Reverted when `executeBatch` is invoked by anyone other than
    ///         the owning burner EOA.
    error NotBurner();

    /// @notice A single sub-call within an `executeBatch` invocation.
    /// @param to    Target address of the sub-call.
    /// @param value ETH to forward with the sub-call (drawn from the proxy's
    ///              balance plus any ETH attached to `executeBatch` itself).
    /// @param data  ABI-encoded calldata to pass to `to`.
    struct Call {
        address to;
        uint256 value;
        bytes data;
    }

    /// @notice The burner EOA that controls this proxy. Set once at
    ///         construction; fixed for the lifetime of the proxy.
    address public immutable burner;

    /// @notice Bind the proxy to its controlling burner. Typically deployed
    ///         via CREATE2 from the burner itself with `salt = burnerEOA`.
    /// @param  _burner The burner EOA that may invoke `executeBatch`.
    constructor(address _burner) {
        burner = _burner;
    }

    /// @notice Execute a batch of sub-calls atomically. Reverts on the first
    ///         failing sub-call, bubbling up the inner revert data so that
    ///         downstream custom errors / require strings remain inspectable
    ///         by the burner EOA's wallet client.
    ///
    /// @dev    Only the burner may call this. Sub-calls are forwarded with
    ///         their requested `value`, so the proxy's balance + `msg.value`
    ///         attached to this call must cover the sum of `calls[i].value`.
    ///         No explicit reentrancy guard: state never mutates inside the
    ///         loop, and the `msg.sender == burner` gate keeps a reentrant
    ///         call from a sub-call target from re-entering `executeBatch`.
    ///
    /// @param  calls The ordered list of sub-calls to execute.
    function executeBatch(Call[] calldata calls) external payable {
        if (msg.sender != burner) {
            revert NotBurner();
        }
        uint256 len = calls.length;
        for (uint256 i = 0; i < len; ) {
            (bool ok, bytes memory ret) = calls[i].to.call{value: calls[i].value}(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
            unchecked {
                ++i;
            }
        }
    }

    /// @notice Accept plain ETH transfers so that wallet-funded top-ups
    ///         (subsequent-listing flow) can deposit value directly to the
    ///         proxy when desired. The dApp typically funds the burner EOA
    ///         instead, but accepting ETH here keeps the proxy a viable
    ///         destination for refunds from delisted listings / top-ups.
    receive() external payable {}
}
