# Solidity API

## EscrowLib

### Status

```solidity
enum Status {
  AwaitingBuyerDecision,
  Reviewed,
  ChallengePeriodEnded,
  InDispute,
  AwaitingRetrial,
  DisputeEndedBuyerWon,
  DisputeEndedPublisherWon,
  AwaitingFinalization
}
```

### Escrow

```solidity
struct Escrow {
  address buyer;
  uint48 disputeDeadline;
  enum EscrowLib.Status status;
  address seller;
  uint64 itemIdx;
  address arbitrator;
  uint96 amount;
  uint96 buyerDisputeFee;
  uint48 retrialDeadline;
  uint8 ratingPlusOne;
  uint128 reservedCoverageWei;
}
```

### RatingAgg

```solidity
struct RatingAgg {
  uint128 sum;
  uint128 count;
}
```

### State

```solidity
struct State {
  uint256 nextEscrowId;
  uint256 feeStoreBalanceWei;
  mapping(uint256 => struct EscrowLib.Escrow) escrows;
  mapping(address => uint256) pendingWithdrawals;
  mapping(address => uint256) publisherStakeOnSuccess;
  mapping(address => uint256) publisherStakeOnLoss;
  mapping(uint64 => struct EscrowLib.RatingAgg) listingRatings;
}
```

### EscrowCreated

```solidity
event EscrowCreated(uint256 escrowId, address buyer, address seller, uint64 itemIdx, uint96 amount)
```

### EscrowDisputed

```solidity
event EscrowDisputed(uint256 escrowId)
```

### EscrowResolved

```solidity
event EscrowResolved(uint256 escrowId, address winner)
```

### EscrowCompleted

```solidity
event EscrowCompleted(uint256 escrowId, address buyer, uint8 rating)
```

### FundsQueued

```solidity
event FundsQueued(address user, uint256 amount)
```

### OnlyBuyer

```solidity
error OnlyBuyer()
```

### DisputeWindowClosed

```solidity
error DisputeWindowClosed()
```

### InvalidState

```solidity
error InvalidState()
```

### InvalidRating

```solidity
error InvalidRating()
```

### DisputeWindowStillOpen

```solidity
error DisputeWindowStillOpen()
```

### OnlyArbitrator

```solidity
error OnlyArbitrator()
```

### NotDisputed

```solidity
error NotDisputed()
```

### InvalidWinner

```solidity
error InvalidWinner()
```

### NoFundsToWithdraw

```solidity
error NoFundsToWithdraw()
```

### createEscrow

```solidity
function createEscrow(struct EscrowLib.State self, address _buyer, address _seller, address _arbitrator, uint64 _itemIdx, uint96 _amount, uint48 _disputeWindow, uint128 _reservedCoverageWei) public returns (uint256)
```

### raiseDispute

```solidity
function raiseDispute(struct EscrowLib.State self, uint256 _escrowId, address _caller, uint96 _buyerDisputeFee) public
```

### approveDelivery

```solidity
function approveDelivery(struct EscrowLib.State self, uint256 _escrowId, address _caller, uint8 rating) public
```

### claimPassedDeadline

```solidity
function claimPassedDeadline(struct EscrowLib.State self, uint256 _escrowId) public
```

### resolveDispute

```solidity
function resolveDispute(struct EscrowLib.State self, uint256 _escrowId, address _caller, uint256 _ruling, uint48 _appealWindow) public returns (address buyer, address seller)
```

### settleAtRuling

```solidity
function settleAtRuling(struct EscrowLib.State self, uint256 _escrowId, uint256 _ruling) public returns (address buyer, address seller)
```

### reopenForAppeal

```solidity
function reopenForAppeal(struct EscrowLib.State self, uint256 _escrowId) public
```

### forceFinalize

```solidity
function forceFinalize(struct EscrowLib.State self, uint256 _escrowId) public returns (address buyer, address seller)
```

### processWithdrawal

```solidity
function processWithdrawal(struct EscrowLib.State self, address _user) public returns (uint256)
```

