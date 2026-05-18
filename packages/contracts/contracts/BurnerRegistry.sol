// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

/// @title BurnerRegistry
///
/// @notice Maps a publisher-controlled burner EOA to the original wallet that
///         authorised it. Used by `FHEListingsGate.createListing` and
///         `JurorCourt.castVote` to resolve the wallet identity behind a
///         burner-signed transaction, in particular to scope FHE ACL grants
///         to that wallet for cross-device recovery.
///
/// @dev    Registration is first-write-wins: the first wallet that calls
///         `fundAndRegister(burnerEOA)` permanently owns that burner. The
///         registry is intentionally append-only; ownership cannot be
///         transferred or cleared, which is what makes the FHE ACL recipient
///         safe to derive from it.
///
///         The contract is deliberately minimal — no admin, no upgrades, no
///         ownership transfer — so that the `wallet` derived from a burner is
///         a function of immutable on-chain state.
contract BurnerRegistry {
    /// @notice Reverted when `fundAndRegister` is called for a burner that has
    ///         already been registered by some wallet. This is the front-run
    ///         protection: the first wallet to claim a burner wins.
    error AlreadyRegistered();

    /// @notice Reverted when forwarding `msg.value` to the burner EOA fails.
    ///         A burner is expected to be a freshly derived EOA with no code,
    ///         so this should only fire if the burner address happens to host
    ///         a contract that rejects ETH (e.g. via a reverting `receive`).
    error FundForwardFailed();

    /// @notice burnerEOA → wallet that registered it. `address(0)` for an
    ///         unregistered burner. Public so callers (including the gate
    ///         contracts) can resolve the wallet via the auto-generated
    ///         getter.
    mapping(address => address) public burnerOwner;

    /// @notice Emitted on a successful first-time registration of a burner.
    ///         Indexers can use this to maintain the burner → wallet map
    ///         without having to call the registry per resolution.
    /// @param  burner The burner EOA being registered.
    /// @param  wallet The original wallet that authorised the burner.
    event BurnerRegistered(address indexed burner, address indexed wallet);

    /// @notice Register `burnerEOA` as owned by `msg.sender` and forward any
    ///         attached ETH to the burner. Intended to be invoked once per
    ///         burner, as part of the publisher's first listing flow.
    ///
    /// @dev    State is updated before the value forward (checks-effects-
    ///         interactions), so any reentrant attempt to register a different
    ///         burner from within the forward call cannot corrupt the
    ///         `burnerOwner` slot already written. Reverts with
    ///         `AlreadyRegistered` if the burner is already claimed and with
    ///         `FundForwardFailed` if the forward call fails.
    ///
    /// @param  burnerEOA The burner address being registered.
    function fundAndRegister(address burnerEOA) external payable {
        if (burnerOwner[burnerEOA] != address(0)) {
            revert AlreadyRegistered();
        }
        burnerOwner[burnerEOA] = msg.sender;
        emit BurnerRegistered(burnerEOA, msg.sender);

        if (msg.value > 0) {
            (bool ok, ) = burnerEOA.call{value: msg.value}("");
            if (!ok) {
                revert FundForwardFailed();
            }
        }
    }
}
