# Solidity API

## JurorCourt

### Dispute

```solidity
struct Dispute {
  contract IArbitrable arbitrable;
  uint256 choices;
  uint256 fee;
  uint256 voteDeadline;
  enum IArbitrator.DisputeStatus status;
  uint256 finalRuling;
  euint128 sellerVotesEnc;
  euint128 buyerVotesEnc;
  uint256 numJurors;
  uint256 votesCast;
}
```

### disputes

```solidity
mapping(uint256 => struct JurorCourt.Dispute) disputes
```

### nextDisputeId

```solidity
uint256 nextDisputeId
```

### admin

```solidity
address admin
```

### InsufficientFee

```solidity
error InsufficientFee()
```

### OnlyAdmin

```solidity
error OnlyAdmin()
```

### VotingEnded

```solidity
error VotingEnded()
```

### NotInVotingPhase

```solidity
error NotInVotingPhase()
```

### AlreadyResolved

```solidity
error AlreadyResolved()
```

### VotingNotEnded

```solidity
error VotingNotEnded()
```

### AppealsNotImplemented

```solidity
error AppealsNotImplemented()
```

### constructor

```solidity
constructor() public
```

### arbitrationCost

```solidity
function arbitrationCost(bytes _extraData) public pure returns (uint256 cost)
```

_Compute the cost of arbitration. It is recommended not to increase it often, as it can be highly time and gas consuming for the arbitrated contracts to cope with fee augmentation._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _extraData | bytes | Can be used to give additional info on the dispute to be created. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| cost | uint256 | Amount to be paid. |

### createDispute

```solidity
function createDispute(uint256 _choices, bytes _extraData) external payable returns (uint256 disputeID)
```

_Create a dispute. Must be called by the arbitrable contract.
Must be paid at least arbitrationCost(_extraData)._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _choices | uint256 | Amount of choices the arbitrator can make in this dispute. |
| _extraData | bytes | Can be used to give additional info on the dispute to be created. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| disputeID | uint256 | ID of the dispute created. |

### castVote

```solidity
function castVote(uint256 disputeID, externalEuint128 inputKeyCt, bytes inputProof) external
```

### executeRuling

```solidity
function executeRuling(uint256 disputeID, uint256 _decryptedSellerVotes, uint256 _decryptedBuyerVotes, address[] _votedSeller, address[] _votedBuyer) external
```

### disputeJurors

```solidity
mapping(uint256 => mapping(address => uint256)) disputeJurors
```

### disputeVoters

```solidity
mapping(uint256 => address[]) disputeVoters
```

### getJurorPayoutData

```solidity
function getJurorPayoutData(uint256 disputeID) external view returns (address[] majority, address[] minority)
```

### appeal

```solidity
function appeal(uint256 _disputeID, bytes _extraData) external payable
```

_Appeal a ruling. Note that it has to be called before the arbitrator contract calls rule._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | ID of the dispute to be appealed. |
| _extraData | bytes | Can be used to give extra info on the appeal. |

### appealCost

```solidity
function appealCost(uint256 _disputeID, bytes _extraData) external view returns (uint256 cost)
```

_Compute the cost of appeal. It is recommended not to increase it often, as it can be highly time and gas consuming for the arbitrated contracts to cope with fee augmentation._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | ID of the dispute to be appealed. |
| _extraData | bytes | Can be used to give additional info on the dispute to be created. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| cost | uint256 | Amount to be paid. |

### disputeStatus

```solidity
function disputeStatus(uint256 _disputeID) external view returns (enum IArbitrator.DisputeStatus status)
```

_Return the status of a dispute._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | ID of the dispute to rule. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| status | enum IArbitrator.DisputeStatus | The status of the dispute. |

### currentRuling

```solidity
function currentRuling(uint256 _disputeID) external view returns (uint256 ruling)
```

_Return the current ruling of a dispute. This is useful for parties to know if they should appeal._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | ID of the dispute. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| ruling | uint256 | The ruling which has been given or the one which will be given if there is no appeal. |

