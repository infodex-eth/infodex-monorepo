# Solidity API

## Listing

```solidity
struct Listing {
  bytes32 title;
  euint128 keyCt;
  address publisher;
  bool exists;
  enum NumCopiesCategory copies;
  uint64 numCopies;
  enum ReleaseStrategy releaseStrategy;
  enum ListingStatus status;
  uint64 blockTimestampWhenPosted;
  uint64 priceCentsUSD;
  bytes12 iv;
  uint32 liveEscrowCount;
  bytes32 manifestId;
  uint128 stakedWei;
  uint128 snapshotCourtCostWei;
  uint128 snapshotDeterrenceWei;
}
```

