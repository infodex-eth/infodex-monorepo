# Solidity API

## ReentrancyAttacker

Re-entrancy attacker. When invoked through
        `BurnerProxy.executeBatch`, attempts to call back into the proxy's
        `executeBatch` a second time. Because the proxy is gated on
        `msg.sender == burner`, the re-entry should revert with
        `NotBurner` (the proxy's `msg.sender` in the reentry is the
        attacker's address, not the burner). The test verifies that the
        attacker cannot escalate beyond what the burner already authorised.

### entryCount

```solidity
uint256 entryCount
```

Number of times `attack` was successfully entered. Public so
        the test can confirm the entry count after the (expected)
        outer revert.

### proxy

```solidity
contract BurnerProxy proxy
```

Target proxy to re-enter.

### constructor

```solidity
constructor(contract BurnerProxy _proxy) public
```

### attack

```solidity
function attack() external payable
```

Called from inside `executeBatch`. The first invocation
        attempts to re-enter `proxy.executeBatch` with an empty call
        list, which should revert with `NotBurner` since `msg.sender`
        is this attacker, not the burner.

