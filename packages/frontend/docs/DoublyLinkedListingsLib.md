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
  uint64[4] sentinelLengths;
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

### SentinelIdxOOB

```solidity
error SentinelIdxOOB()
```

M24.6 (S3): reverted by `sentinelLength` when `listId >= 4`.

### getListingIdxFromNodeIdx

```solidity
function getListingIdxFromNodeIdx(uint64 nodeIdx) internal pure returns (uint64)
```

### getNodeFromListingIdx

```solidity
function getNodeFromListingIdx(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) internal view returns (struct DoublyLinkedListingsLib.ListingNode)
```

### sentinelLength

```solidity
function sentinelLength(struct DoublyLinkedListingsLib.List self, uint8 listId) internal view returns (uint64)
```

M24.6 (S3): the live number of listings in a sentinel's list.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| self | struct DoublyLinkedListingsLib.List |  |
| listId | uint8 | 0 unsold, 1 sold, 2 delisted, 3 under-staked active. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| [0] | uint64 | The O(1) tracked length of that sentinel's list. Equals a full         cursor walk of the list (asserted by the invariant test). |

### initialize

```solidity
function initialize(struct DoublyLinkedListingsLib.List self) public
```

Initializes the linked list. Must be called before appending/removing.

### appendToUnsold

```solidity
function appendToUnsold(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) public
```

Add a given listing node to the unsold list.

### appendToUnderStaked

```solidity
function appendToUnderStaked(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) public
```

Add a given listing node to the under-staked list (SR3,
        spec §3.4). Routed to by `FHEListingsGate.createListing` when
        the publisher's stake is below the perfect-trust threshold.

### moveToSold

```solidity
function moveToSold(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) public
```

Move a given listing to the sold list. Accepts source list 0
        (unsold) or 3 (under-staked) — both represent Active listings
        that can be purchased.

### moveToDelisted

```solidity
function moveToDelisted(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) public
```

Move a given listing to the delisted list. Accepts source list
        0 (unsold) or 3 (under-staked) — both represent Active listings
        that can be delisted by their publisher.

### moveToFullyStaked

```solidity
function moveToFullyStaked(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) public
```

Promote an under-staked listing back to the main unsold feed
        (SR3, spec §3.4). Called by `FHEListingsGate.topUpStake` when
        a top-up raises `stakedWei` above the perfect-trust threshold.

### moveToUnderStaked

```solidity
function moveToUnderStaked(struct DoublyLinkedListingsLib.List self, uint64 listingIdx) public
```

Demote an unsold listing to the under-staked list — the strict
        inverse of `moveToFullyStaked`. Called by the gate's
        `_unlockStake` when a dispute-settlement slash drops an Active
        listing's `stakedWei` below `snapshotCourtCostWei +
        snapshotDeterrenceWei`, so the default feed (sentinel 0) never
        shows an under-staked listing and a later threshold-crossing
        `topUpStake` finds the node where `moveToFullyStaked` expects
        it (list 3).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| self | struct DoublyLinkedListingsLib.List |  |
| listingIdx | uint64 | The listing whose node moves from sentinel 0 to 3. |

