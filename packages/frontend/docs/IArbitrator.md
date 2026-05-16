# Solidity API

## IArbitrator

### DisputeStatus

```solidity
enum DisputeStatus {
  Waiting,
  Appealable,
  Solved
}
```

### DisputeCreation

```solidity
event DisputeCreation(uint256 _disputeID, contract IArbitrable _arbitrable)
```

_To be emitted when a dispute is created._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | ID of the dispute. |
| _arbitrable | contract IArbitrable | The contract which created the dispute. |

### AppealPossible

```solidity
event AppealPossible(uint256 _disputeID, contract IArbitrable _arbitrable)
```

_To be emitted when a dispute can be appealed._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | ID of the dispute. |
| _arbitrable | contract IArbitrable | The contract which created the dispute. |

### AppealDecision

```solidity
event AppealDecision(uint256 _disputeID, contract IArbitrable _arbitrable)
```

_To be emitted when the current ruling is appealed._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | ID of the dispute. |
| _arbitrable | contract IArbitrable | The contract which created the dispute. |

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

### arbitrationCost

```solidity
function arbitrationCost(bytes _extraData) external view returns (uint256 cost)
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

