# Solidity API

## IArbitrable

### MetaEvidence

```solidity
event MetaEvidence(uint256 _metaEvidenceID, string _evidence)
```

_To be emitted when meta-evidence is submitted._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _metaEvidenceID | uint256 | Unique identifier of meta-evidence. |
| _evidence | string | A link to the meta-evidence JSON. |

### Dispute

```solidity
event Dispute(contract IArbitrator _arbitrator, uint256 _disputeID, uint256 _metaEvidenceID, uint256 _evidenceGroupID)
```

_To be emitted when a dispute is created to link the correct meta-evidence to the disputeID._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _arbitrator | contract IArbitrator | The arbitrator of the contract. |
| _disputeID | uint256 | ID of the dispute in the Arbitrator contract. |
| _metaEvidenceID | uint256 | Unique identifier of meta-evidence. |
| _evidenceGroupID | uint256 | Unique identifier of the evidence group that is linked to this dispute. |

### Evidence

```solidity
event Evidence(contract IArbitrator _arbitrator, uint256 _evidenceGroupID, address _party, string _evidence)
```

_To be raised when evidence is submitted. Should point to the resource (evidences are not to be stored on chain due to gas considerations)._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _arbitrator | contract IArbitrator | The arbitrator of the contract. |
| _evidenceGroupID | uint256 | Unique identifier of the evidence group that is linked to this dispute. |
| _party | address | The address of the party submiting the evidence. Note that 0x0 refers to evidence not submitted by any party. |
| _evidence | string | A URI to the evidence JSON file whose name should be its keccak256 hash followed by .json. |

### Ruling

```solidity
event Ruling(contract IArbitrator _arbitrator, uint256 _disputeID, uint256 _ruling)
```

_To be emitted when a ruling is obtained._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _arbitrator | contract IArbitrator | The arbitrator resolving the dispute. |
| _disputeID | uint256 | ID of the dispute in the Arbitrator contract. |
| _ruling | uint256 | The ruling which was given. |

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

