// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title BurnerRegistry
///
/// @notice Maps a publisher-controlled burner EOA to the original wallet that
///         authorised it. Used by `FHEListingsGate.createListing` and
///         `JurorCourt.castVote` to resolve the wallet identity behind a
///         burner-signed transaction, in particular to scope FHE ACL grants
///         to that wallet for cross-device recovery.
///
/// @dev    Registration requires an EIP-712 signature from the burner over the
///         claiming wallet's address. This forecloses the front-run vector
///         where an attacker observes the victim's `fundAndRegister(B)` in the
///         mempool and submits their own with higher gas: without the burner's
///         private key the attacker cannot produce a valid signature binding
///         `B` to their wallet. See
///         `LISTING_FLOW_SECURITY_REMEDIATION.md` finding #1.
///
///         The mapping is mutable through `revokeBurner` (callable by the
///         current owner wallet only), enabling recovery if a burner key
///         leaks. After revocation, the slot can be reclaimed by re-running
///         `fundAndRegister` with a fresh signature. Cross-wallet
///         re-registration is structurally impossible without the burner's
///         private key, so an honest user can always reclaim a burner they
///         previously revoked.
///
///         The contract is deliberately minimal — no admin, no upgrades — so
///         that the `wallet` derived from a burner is a function of immutable
///         on-chain state plus the burner's own signing capability.
contract BurnerRegistry is EIP712 {
    /// @notice Reverted when `fundAndRegister` is called for a burner that is
    ///         currently registered. Re-registration is only permitted after
    ///         `revokeBurner` clears the slot.
    error AlreadyRegistered();

    /// @notice Reverted when forwarding `msg.value` to the burner EOA fails.
    ///         A burner is expected to be a freshly derived EOA with no code,
    ///         so this should only fire if the burner address happens to host
    ///         a contract that rejects ETH (e.g. via a reverting `receive`).
    error FundForwardFailed();

    /// @notice Reverted when the EIP-712 signature does not recover to
    ///         `burnerEOA`. The signature must be produced by the burner
    ///         itself over the claiming wallet's address.
    error InvalidBurnerSignature();

    /// @notice Reverted when `revokeBurner` is called by anyone other than the
    ///         wallet that currently owns the burner registration.
    error NotBurnerOwner();

    /// @notice EIP-712 typehash for the `RegisterBurner` payload. The burner
    ///         signs this to authorise a specific wallet to claim it.
    bytes32 public constant REGISTER_BURNER_TYPEHASH =
        keccak256("RegisterBurner(address wallet)");

    /// @notice burnerEOA → wallet that registered it. `address(0)` for an
    ///         unregistered (or revoked) burner. Public so callers (including
    ///         the gate contracts) can resolve the wallet via the
    ///         auto-generated getter.
    mapping(address => address) public burnerOwner;

    /// @notice Emitted on a successful registration of a burner. Re-emits on
    ///         each post-revoke re-registration so indexers see the latest
    ///         owner.
    /// @param  burner The burner EOA being registered.
    /// @param  wallet The wallet that authorised the burner.
    event BurnerRegistered(address indexed burner, address indexed wallet);

    /// @notice Emitted on a successful revocation of a burner registration.
    /// @param  burner The burner EOA whose ownership slot is cleared.
    /// @param  wallet The wallet that previously owned the burner (the caller).
    event BurnerRevoked(address indexed burner, address indexed wallet);

    constructor() EIP712("InfoDEX-BurnerRegistry", "1") {}

    /// @notice Domain separator exposed so off-chain signers can verify their
    ///         construction matches the on-chain expectation.
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    /// @notice Compute the EIP-712 digest the burner must sign to authorise
    ///         `wallet` as its owner. Off-chain code can call this view to
    ///         double-check digest construction.
    /// @param  wallet The wallet that will own the burner after registration.
    /// @return digest The EIP-712 digest to sign.
    function hashRegisterBurner(address wallet) public view returns (bytes32 digest) {
        digest = _hashTypedDataV4(
            keccak256(abi.encode(REGISTER_BURNER_TYPEHASH, wallet))
        );
    }

    /// @notice Register `burnerEOA` as owned by `msg.sender` and forward any
    ///         attached ETH to the burner. The burner must have signed an
    ///         EIP-712 `RegisterBurner({wallet: msg.sender})` payload.
    ///
    /// @dev    Storage is updated before the value forward (checks-effects-
    ///         interactions). Reverts:
    ///           - `InvalidBurnerSignature` if `sig` does not recover to
    ///             `burnerEOA` (or recovers to `address(0)`).
    ///           - `AlreadyRegistered` if the burner is currently registered.
    ///           - `FundForwardFailed` if the forward call fails.
    ///
    /// @param  burnerEOA The burner address being registered.
    /// @param  sig       EIP-712 signature by `burnerEOA` over
    ///                   `RegisterBurner({wallet: msg.sender})`.
    function fundAndRegister(address burnerEOA, bytes calldata sig) external payable {
        if (burnerOwner[burnerEOA] != address(0)) {
            revert AlreadyRegistered();
        }

        bytes32 digest = hashRegisterBurner(msg.sender);
        address recovered = ECDSA.recover(digest, sig);
        if (recovered == address(0) || recovered != burnerEOA) {
            revert InvalidBurnerSignature();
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

    /// @notice Clear the burner → wallet mapping. Only the wallet that
    ///         currently owns the burner may revoke. After revocation the
    ///         burner can be re-registered (same wallet only, unless a new
    ///         signature from the burner authorises a different wallet —
    ///         which requires the burner's private key).
    /// @param  burnerEOA The burner EOA to revoke.
    function revokeBurner(address burnerEOA) external {
        if (burnerOwner[burnerEOA] != msg.sender) {
            revert NotBurnerOwner();
        }
        burnerOwner[burnerEOA] = address(0);
        emit BurnerRevoked(burnerEOA, msg.sender);
    }
}
