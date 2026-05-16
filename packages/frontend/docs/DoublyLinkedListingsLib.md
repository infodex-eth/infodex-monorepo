# Solidity API

## DoublyLinkedListingsLib

### ListingNode

```solidity
struct ListingNode {
  uint64 next;
  uint64 prev;
  bool isInserted;
  uint8 listId;
}
```

### List

```solidity
struct List {
  mapping(uint64 => struct DoublyLinkedListingsLib.ListingNode) nodes;
}
```

### SENTINEL_UNSOLD_IDX

```solidity
uint64 SENTINEL_UNSOLD_IDX
```

### SENTINEL_SOLD_IDX

```solidity
uint64 SENTINEL_SOLD_IDX
```

### SENTINEL_DELISTED_IDX

```solidity
uint64 SENTINEL_DELISTED_IDX
```

### ListingNodeIdxOOB

```solidity
error ListingNodeIdxOOB()
```

### ListingNodeAlreadyExists

```solidity
error ListingNodeAlreadyExists()
```

### ListingNodeHasntBeenInserted

```solidity
error ListingNodeHasntBeenInserted()
```

### ListingNodeWrongList

```solidity
error ListingNodeWrongList()
```

### getListingIdxFromNodeIdx

```solidity
function getListingIdxFromNodeIdx(uint64 nodeIdx) internal pure returns (uint64)
```

### getNodeFromListingIdx

```solidity
function getNodeFromListingIdx(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) internal view returns (struct DoublyLinkedListingsLib.ListingNode)
```

### initialize

```solidity
function initialize(struct DoublyLinkedListingsLib.List self) internal
```

Initializes the linked list. Must be called before appending/removing.

### appendToUnsold

```solidity
function appendToUnsold(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) internal
```

Add a given listing node to the unsold list.

### moveToSold

```solidity
function moveToSold(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) internal
```

Move a given listing to the sold list.

### moveToDelisted

```solidity
function moveToDelisted(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) internal
```

Move a given listing to the delisted list.

