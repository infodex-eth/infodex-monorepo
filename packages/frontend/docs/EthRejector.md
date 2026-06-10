# Solidity API

## EthRejector

A contract that rejects any incoming ETH. Used in place of a
        "burner EOA" to simulate the case where `BurnerRegistry.
        fundAndRegister`'s value-forward step fails.

### RejectsEth

```solidity
error RejectsEth()
```

### receive

```solidity
receive() external payable
```

