# Solidity API

## MockDoublyLinkedListings

### constructor

```solidity
constructor() public
```

### appendNode

```solidity
function appendNode(uint64 listingIdx) external
```

### appendUnderStakedNode

```solidity
function appendUnderStakedNode(uint64 listingIdx) external
```

### removeNode

```solidity
function removeNode(uint64 listingIdx) external
```

### delistNode

```solidity
function delistNode(uint64 listingIdx) external
```

### promoteNode

```solidity
function promoteNode(uint64 listingIdx) external
```

### demoteNode

```solidity
function demoteNode(uint64 listingIdx) external
```

### sentinelLength

```solidity
function sentinelLength(uint8 listId) external view returns (uint64)
```

