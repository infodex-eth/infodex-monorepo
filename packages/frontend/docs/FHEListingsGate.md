# Solidity API

## FHEListingsGate

This contract guards listings and releases them upon purchase.

### NumCopiesCategory

```solidity
enum NumCopiesCategory {
  One,
  N,
  Infinite
}
```

### ReleaseStrategy

```solidity
enum ReleaseStrategy {
  SoftFinality,
  SafeFinality,
  HardFinality
}
```

### ListingStatus

```solidity
enum ListingStatus {
  Active,
  Sold,
  Delisted
}
```

### Listing

```solidity
struct Listing {
  bytes32 title;
  euint128 keyCt;
  address publisher;
  bool exists;
  enum FHEListingsGate.NumCopiesCategory copies;
  uint64 numCopies;
  enum FHEListingsGate.ReleaseStrategy releaseStrategy;
  enum FHEListingsGate.ListingStatus status;
  uint64 blockTimestampWhenPosted;
  uint64 priceCentsUSD;
}
```

### listings

```solidity
struct FHEListingsGate.Listing[] listings
```

### Publisher

//////////////////////////////////////////
                PUBLISHER
//////////////////////////////////////////

```solidity
struct Publisher {
  address selfAddress;
  uint64[] listingsIdxs;
}
```

### arbitratorContract

```solidity
contract IArbitrator arbitratorContract
```

### disputeToEscrow

```solidity
mapping(uint256 => uint256) disputeToEscrow
```

### publisherStake

```solidity
mapping(address => uint256) publisherStake
```

### publisherLockedStake

```solidity
mapping(address => uint256) publisherLockedStake
```

### escrowLockedStake

```solidity
mapping(uint256 => uint256) escrowLockedStake
```

### constructor

```solidity
constructor() public
```

### NotOg

```solidity
error NotOg()
```

### FeeBalanceIs0

```solidity
error FeeBalanceIs0()
```

### NotAPublisher

```solidity
error NotAPublisher()
```

### AlreadyAPublisher

```solidity
error AlreadyAPublisher()
```

### BadNumberOfCopies

```solidity
error BadNumberOfCopies(uint64 numCopies)
```

### InsufficientFunds

```solidity
error InsufficientFunds()
```

### PaymentFailed

```solidity
error PaymentFailed()
```

### SenderAlreadyBoughtIt

```solidity
error SenderAlreadyBoughtIt()
```

### ListingIsSoldOut

```solidity
error ListingIsSoldOut()
```

### SenderDidntBuyIt

```solidity
error SenderDidntBuyIt()
```

### AlreadyReleased

```solidity
error AlreadyReleased()
```

### FinalityNotSatisfied

```solidity
error FinalityNotSatisfied()
```

### CantFetchMoreListingsThan

```solidity
error CantFetchMoreListingsThan(uint16)
```

### CallerNotArbitrator

```solidity
error CallerNotArbitrator()
```

### NotAParty

```solidity
error NotAParty()
```

### isOg

```solidity
modifier isOg()
```

### setArbitrator

```solidity
function setArbitrator(address _arbitrator) external
```

### depositStake

```solidity
function depositStake() external payable
```

### withdrawStake

```solidity
function withdrawStake(uint256 amount) external
```

### ogWithdraw

```solidity
function ogWithdraw() public
```

### getSelfPublisherProfile

```solidity
function getSelfPublisherProfile() public view returns (address selfAddress, uint256 totalListings)
```

### getSelfPublisherListingAtIndex

```solidity
function getSelfPublisherListingAtIndex(uint256 arrayIndex) public view returns (uint64)
```

### addSelfPublisher

```solidity
function addSelfPublisher() public
```

### ListingPosted

```solidity
event ListingPosted(address publisher, uint64 listingIdx, enum FHEListingsGate.ReleaseStrategy releaseStrategy, uint64 priceCentsUSD, enum FHEListingsGate.NumCopiesCategory copies, uint64 numCopies, uint64 blockTimestampWhenPosted)
```

### createListing

```solidity
function createListing(bytes32 title, uint64 priceCentsUSD, enum FHEListingsGate.NumCopiesCategory copies, enum FHEListingsGate.ReleaseStrategy releaseStrategy, uint64 numCopies, externalEuint128 inputKeyCt, bytes inputProof, string metaEvidenceURI) external payable
```

### buyListing

```solidity
function buyListing(uint64 listingIdx) external payable
```

### raiseDispute

```solidity
function raiseDispute(uint256 escrowId) external payable
```

### submitEvidence

```solidity
function submitEvidence(uint256 escrowId, string evidenceURI) external
```

### approveDelivery

```solidity
function approveDelivery(uint256 escrowId, uint8 rating) external
```

### claimPassedDeadline

```solidity
function claimPassedDeadline(uint256 escrowId) external
```

### _unlockStake

```solidity
function _unlockStake(uint256 escrowId) internal
```

### rule

```solidity
function rule(uint256 _disputeID, uint256 _ruling) external
```

_Give a ruling for a dispute. Must be called by the arbitrator.
The purpose of this function is to ensure that the address calling it has the right to rule on the contract._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | ID of the dispute in the Arbitrator contract. |
| _ruling | uint256 | Ruling given by the arbitrator. Note that 0 is reserved for "Not able/wanting to make a decision". |

### triggerDefaultFinalization

```solidity
function triggerDefaultFinalization(uint256 escrowId) external
```

### getTrustValue

```solidity
function getTrustValue(uint64 listingIdx) public view returns (uint256)
```

### withdrawFromEscrow

```solidity
function withdrawFromEscrow() external
```

### getEscrow

```solidity
function getEscrow(uint256 escrowId) external view returns (struct EscrowLib.Escrow)
```

### getPendingBalance

```solidity
function getPendingBalance(address user) external view returns (uint256)
```

### allowBuyerToAccess

```solidity
function allowBuyerToAccess(uint64 listingIdx) public
```

### getListings

```solidity
function getListings(uint64 nodeIdxStart, uint16 cnt, bool isSearchDirectionPast) public view returns (struct FHEListingsGate.Listing[] listingsOut, uint64[] idxsOut)
```

Fetches a page of listings via the doubly-linked list, paired with
        their array indices so callers can feed `listingIdx` into `buyListing`.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| nodeIdxStart | uint64 | The starting node index (typically a sentinel: 0 unsold, 1 sold, 2 delisted). |
| cnt | uint16 | Maximum number of listings to return (capped at MAX_LISTINGS_IN_FETCH). |
| isSearchDirectionPast | bool | If true, walks `prev` (newest-first when starting from a sentinel head);                              if false, walks `next` (oldest-first). |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| listingsOut | struct FHEListingsGate.Listing[] | The fetched Listing structs, in traversal order. |
| idxsOut | uint64[] | Parallel array of indices into the `listings` storage array; `idxsOut[i]`                 is the canonical `listingIdx` for `listingsOut[i]` and can be passed to                 `buyListing`. |

