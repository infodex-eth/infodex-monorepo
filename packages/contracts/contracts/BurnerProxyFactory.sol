// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import {BurnerProxy} from "./BurnerProxy.sol";

/// @title BurnerProxyFactory
///
/// @notice Singleton CREATE2 deployer for `BurnerProxy` instances. Externally
///         owned accounts cannot execute the `CREATE2` opcode directly, so
///         every burner-signed proxy deployment goes through this factory.
///
/// @dev    The proxy address is `CREATE2(deployer = factoryAddr,
///         salt = bytes32(uint256(uint160(burnerEOA))),
///         code = BurnerProxy.creationCode ++ abi.encode(burnerEOA))`.
///         Both the factory address and the init code are constants for a
///         given network deployment, so the predicted address is purely a
///         function of the burner EOA — which is itself derived
///         deterministically from `(wallet, chainId)`. This is what makes
///         cross-device recovery possible: the proxy address is reproducible
///         from the wallet alone.
///
///         The factory is permissionless: any caller can deploy any burner's
///         proxy. There is no risk in this because the proxy's controlling
///         burner is sealed in via constructor argument, and only that burner
///         can call `executeBatch`. Front-running the proxy deployment to a
///         different `burner` argument would land at a different CREATE2
///         address (the burner is part of the init code hash), so the
///         deployed-at-predicted-address invariant still holds.
contract BurnerProxyFactory {
    /// @notice Emitted on each successful proxy deployment. Indexers can use
    ///         this to enumerate burner → proxy mappings without recomputing
    ///         CREATE2 off-chain.
    /// @param  burner The burner EOA bound to the deployed proxy.
    /// @param  proxy  The address at which the proxy was deployed.
    event BurnerProxyDeployed(address indexed burner, address indexed proxy);

    /// @notice Reverted if the CREATE2 deployment fails (typically because a
    ///         proxy already exists at the predicted address).
    error DeployFailed();

    /// @notice Deploy a `BurnerProxy(burnerEOA)` at the deterministic CREATE2
    ///         address. Reverts via `DeployFailed` if the address already
    ///         holds code (i.e. this burner's proxy is already deployed).
    /// @param  burnerEOA The burner EOA that will own the deployed proxy.
    /// @return proxy     The address at which the proxy now lives.
    function deployProxy(address burnerEOA) external returns (address proxy) {
        bytes32 salt = bytes32(uint256(uint160(burnerEOA)));
        bytes memory initCode = abi.encodePacked(
            type(BurnerProxy).creationCode,
            abi.encode(burnerEOA)
        );

        assembly {
            proxy := create2(0, add(initCode, 0x20), mload(initCode), salt)
        }
        if (proxy == address(0)) {
            revert DeployFailed();
        }
        emit BurnerProxyDeployed(burnerEOA, proxy);
    }

    /// @notice Predict the CREATE2 address of a `BurnerProxy(burnerEOA)`
    ///         without deploying it. Used by the dApp to address the proxy
    ///         off-chain (Turbo top-ups, listing batches, etc.) before its
    ///         first deployment.
    /// @param  burnerEOA The burner EOA that would own the proxy.
    /// @return proxy     The deterministic address.
    function predictProxyAddress(address burnerEOA) external view returns (address proxy) {
        bytes32 salt = bytes32(uint256(uint160(burnerEOA)));
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(type(BurnerProxy).creationCode, abi.encode(burnerEOA))
        );
        proxy = address(
            uint160(
                uint256(
                    keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash))
                )
            )
        );
    }
}
