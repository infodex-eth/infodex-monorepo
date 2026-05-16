# Solidity API

## ListingsGate

This contract guards listings and
        releases them upon purchase.

### ListingCopies

```solidity
enum ListingCopies {
  One,
  N,
  Infinite
}
```

### Listing

Represents a unique listing.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |

```solidity
struct Listing {
  bytes32 title;
  address publisher;
  bool sold;
  enum ListingsGate.ListingCopies copies;
  uint64 numCopies;
  uint64 priceCentsUSD;
}
```

### listings

```solidity
struct ListingsGate.Listing[] listings
```

### Publisher

._________________________________________
|                                        |
|                PUBLISHER               |
|________________________________________|

```solidity
struct Publisher {
  address selfAddress;
  uint64[] listingsIdxs;
}
```

### constructor

```solidity
constructor() public
```

Set dummy publishers[0] for existace checking.
    And publishers[1] to admin (msg.sender).

### NotAPublisher

```solidity
error NotAPublisher()
```

### getSelfPublisher

```solidity
function getSelfPublisher() public view returns (struct ListingsGate.Publisher)
```

### AlreadyAPublisher

```solidity
error AlreadyAPublisher()
```

### addSelfPublisher

```solidity
function addSelfPublisher() public
```

### InsufficientFunds

```solidity
error InsufficientFunds(uint256 shortOfWei)
```

### PaymentFailed

```solidity
error PaymentFailed()
```

### createListing

```solidity
function createListing(bytes32 title, uint64 priceCentsUSD, enum ListingsGate.ListingCopies copies, uint64 numCopies) external payable
```

### purchaseListing

```solidity
function purchaseListing(uint64 listingIdx) external payable
```

