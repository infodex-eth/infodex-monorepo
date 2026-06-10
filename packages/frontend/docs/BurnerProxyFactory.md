# Solidity API

## BurnerProxyFactory

Singleton CREATE2 deployer for `BurnerProxy` instances. Externally
        owned accounts cannot execute the `CREATE2` opcode directly, so
        every burner-signed proxy deployment goes through this factory.

_The proxy address is `CREATE2(deployer = factoryAddr,
        salt = bytes32(uint256(uint160(burnerEOA))),
        code = BurnerProxy.creationCode ++ abi.encode(burnerEOA))`.
        Both the factory address and the init code are constants for a
        given network deployment, so the predicted address is purely a
        function of the burner EOA — which is itself derived
        deterministically from `(wallet, chainId)`. This is what makes
        cross-device recovery possible: the proxy address is reproducible
        from the wallet alone.

        The factory is permissionless: any caller can deploy any burner's
        proxy. There is no risk in this because the proxy's controlling
        burner is sealed in via constructor argument, and only that burner
        can call `executeBatch`. Front-running the proxy deployment to a
        different `burner` argument would land at a different CREATE2
        address (the burner is part of the init code hash), so the
        deployed-at-predicted-address invariant still holds._

### BurnerProxyDeployed

```solidity
event BurnerProxyDeployed(address burner, address proxy)
```

Emitted on each successful proxy deployment. Indexers can use
        this to enumerate burner → proxy mappings without recomputing
        CREATE2 off-chain.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| burner | address | The burner EOA bound to the deployed proxy. |
| proxy | address | The address at which the proxy was deployed. |

### DeployFailed

```solidity
error DeployFailed()
```

Reverted if the CREATE2 deployment fails (typically because a
        proxy already exists at the predicted address).

### deployProxy

```solidity
function deployProxy(address burnerEOA) external returns (address proxy)
```

Deploy a `BurnerProxy(burnerEOA)` at the deterministic CREATE2
        address. Reverts via `DeployFailed` if the address already
        holds code (i.e. this burner's proxy is already deployed).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| burnerEOA | address | The burner EOA that will own the deployed proxy. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| proxy | address | The address at which the proxy now lives. |

### predictProxyAddress

```solidity
function predictProxyAddress(address burnerEOA) external view returns (address proxy)
```

Predict the CREATE2 address of a `BurnerProxy(burnerEOA)`
        without deploying it. Used by the dApp to address the proxy
        off-chain (Turbo top-ups, listing batches, etc.) before its
        first deployment.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| burnerEOA | address | The burner EOA that would own the proxy. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| proxy | address | The deterministic address. |

