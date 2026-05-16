# Solidity API

## FHECounter

### getCount

```solidity
function getCount() external view returns (euint32)
```

Returns the current count

### increment

```solidity
function increment(externalEuint32 inputEuint32, bytes inputProof) external
```

Increments the counter by a specific value

### decrement

```solidity
function decrement(externalEuint32 inputEuint32, bytes inputProof) external
```

Decrements the counter by a specific value

_This example omits overflow/underflow checks for simplicity and readability.
In a production contract, proper range checks should be implemented._

