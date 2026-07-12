# Solidity API

## SettlementLib

M26.0b: the dispute-settlement math extracted out of
        `FHEListingsGate` into a third external (delegatecall-linked)
        library — the exact pattern `EscrowLib` / `DoublyLinkedListingsLib`
        already use — to claw back ~1,240 B of the gate's deployed bytecode
        under the EIP-170 limit (see EIP-170-CODE-SIZE-REDUCTION-STRATEGIES
        .md §5.5). It holds NO storage: every function runs on the GATE's
        storage via delegatecall and receives the gate's storage as explicit
        pointers (`EscrowLib.State`, the `Listing`, and the per-escrow /
        per-listing / per-publisher mappings) plus value args.

        `finalRound` is computed gate-side (from `IJurorCourt.getAppealRound`)
        and passed in, so this library needs NO arbitrator reference. The
        slash amount is RETURNED so the gate keeps emitting its own
        `StakeSlashed` / `BuyerFeeSlashed` events (their declarations stay on
        the gate, behaviour-identical including log order).

### applyContingentSettlement

```solidity
function applyContingentSettlement(struct EscrowLib.State escrowState, struct Listing listing, mapping(uint256 => uint128) publisherCourtStakeWei, mapping(uint256 => uint128) buyerCourtStakeWei, mapping(uint256 => uint128) publisherAppealHeldWei, mapping(uint64 => uint128) reservedStakeWei, mapping(address => uint256) publisherLockedStakeWei, mapping(uint256 => mapping(uint8 => struct RoundContribution)) appealContributions, uint256 escrowId, uint64 listingIdx, uint256 disputeID, address buyer, uint256 ruling, address[] majority, uint8 finalRound) public returns (uint256 slashedWei)
```

The contingent-refund walk + juror/platform routing for
        `FHEListingsGate.finalizeIfAppealWindowClosed`. Body relocated
        verbatim from the gate's former `_applyContingentSettlement`; the
        only changes are that `finalRound` arrives as a parameter (was an
        inline `_disputeAppealRound` call) and the two `emit` sites set
        the `slashedWei` return value instead (the gate emits).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| escrowState | struct EscrowLib.State | The gate's `EscrowLib.State` (delegatecall). |
| listing | struct Listing | The disputed escrow's listing (storage). |
| publisherCourtStakeWei | mapping(uint256 &#x3D;&gt; uint128) | Per-escrow publisher court-stake side. |
| buyerCourtStakeWei | mapping(uint256 &#x3D;&gt; uint128) | Per-escrow buyer court-stake side. |
| publisherAppealHeldWei | mapping(uint256 &#x3D;&gt; uint128) | Per-escrow publisher appeal-held bucket (H2). |
| reservedStakeWei | mapping(uint64 &#x3D;&gt; uint128) | Per-listing reserved-coverage aggregate. |
| publisherLockedStakeWei | mapping(address &#x3D;&gt; uint256) | Per-publisher O(1) locked-stake aggregate. |
| appealContributions | mapping(uint256 &#x3D;&gt; mapping(uint8 &#x3D;&gt; struct RoundContribution)) | Per-(dispute, round) contribution records. |
| escrowId | uint256 | The settling escrow. |
| listingIdx | uint64 | `escrow.itemIdx` (the listing index). |
| disputeID | uint256 | The dispute id (indexes `appealContributions`). |
| buyer | address | `escrow.buyer`. |
| ruling | uint256 | Final ruling (1 = seller wins, 2 = buyer wins). |
| majority | address[] | The majority jurors (paid the juror pool). |
| finalRound | uint8 | Gate-computed appeal round (loop bound). |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| slashedWei | uint256 | Buyer-wins: the publisher base slashed;                               seller-wins: `jurorPool + deterrence`. The                               gate emits `StakeSlashed`/`BuyerFeeSlashed`                               with this value. |

### applyAppealFallback

```solidity
function applyAppealFallback(struct EscrowLib.State escrowState, struct Listing listing, mapping(uint256 => uint128) publisherCourtStakeWei, mapping(uint256 => uint128) buyerCourtStakeWei, mapping(uint256 => uint128) publisherAppealHeldWei, mapping(uint64 => uint128) reservedStakeWei, mapping(address => uint256) publisherLockedStakeWei, mapping(uint256 => mapping(uint8 => struct RoundContribution)) appealContributions, uint256 escrowId, uint256 disputeID, uint8 finalRound) public
```

The contingent-refund walk + residual refunds + 50/50 split for
        `FHEListingsGate.executeAppealFallback` (the abandoned-retrial
        terminal). Body relocated verbatim from the gate; `finalRound`
        arrives as a parameter (was an inline `_disputeAppealRound`
        call). The gate keeps the guards, the `wasFallback`/`status`
        writes, `_unlockStake`, and the `Ruling`/`FallbackSettled` emits.
        Shares the contingent-walk shape with `applyContingentSettlement`
        so the optimizer de-dups it inside the library (the gate sheds
        both copies). Platform balance is intentionally untouched.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| escrowState | struct EscrowLib.State | The gate's `EscrowLib.State` (delegatecall). |
| listing | struct Listing | The disputed escrow's listing (storage). |
| publisherCourtStakeWei | mapping(uint256 &#x3D;&gt; uint128) | Per-escrow publisher court-stake side. |
| buyerCourtStakeWei | mapping(uint256 &#x3D;&gt; uint128) | Per-escrow buyer court-stake side. |
| publisherAppealHeldWei | mapping(uint256 &#x3D;&gt; uint128) | Per-escrow publisher appeal-held bucket (H2). |
| reservedStakeWei | mapping(uint64 &#x3D;&gt; uint128) | Per-listing reserved-coverage aggregate. M26.0b                               (C2): the free-base refund reserves this much                               for the live sibling escrows. |
| publisherLockedStakeWei | mapping(address &#x3D;&gt; uint256) | Per-publisher O(1) locked-stake aggregate. |
| appealContributions | mapping(uint256 &#x3D;&gt; mapping(uint8 &#x3D;&gt; struct RoundContribution)) | Per-(dispute, round) contribution records. |
| escrowId | uint256 | The settling escrow. |
| disputeID | uint256 | The dispute id (indexes `appealContributions`). |
| finalRound | uint8 | Gate-computed appeal round (loop bound). |

