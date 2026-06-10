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

### SENTINEL_UNDERSTAKED_IDX

```solidity
uint64 SENTINEL_UNDERSTAKED_IDX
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

### appendToUnderStaked

```solidity
function appendToUnderStaked(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) internal
```

Add a given listing node to the under-staked list (SR3,
        spec §3.4). Routed to by `FHEListingsGate.createListing` when
        the publisher's stake is below the perfect-trust threshold.

### moveToSold

```solidity
function moveToSold(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) internal
```

Move a given listing to the sold list. Accepts source list 0
        (unsold) or 3 (under-staked) — both represent Active listings
        that can be purchased.

### moveToDelisted

```solidity
function moveToDelisted(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) internal
```

Move a given listing to the delisted list. Accepts source list
        0 (unsold) or 3 (under-staked) — both represent Active listings
        that can be delisted by their publisher.

### moveToFullyStaked

```solidity
function moveToFullyStaked(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) internal
```

Promote an under-staked listing back to the main unsold feed
        (SR3, spec §3.4). Called by `FHEListingsGate.topUpStake` when
        a top-up raises `stakedWei` above the perfect-trust threshold.

