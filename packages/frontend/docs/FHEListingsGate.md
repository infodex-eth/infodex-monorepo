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
  bytes12 iv;
  uint32 liveEscrowCount;
  bytes32 manifestId;
  uint128 stakedWei;
  uint128 snapshotCourtCostWei;
  uint128 snapshotDeterrenceWei;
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

### publisherCourtStakeWei

```solidity
mapping(uint256 => uint128) publisherCourtStakeWei
```

SR5 court-stake bookkeeping. The publisher's and buyer's
        courtCost-side balances are tracked per-escrow because
        `listing.stakedWei` is shared across concurrent escrows on
        N/Infinite-copy listings — each escrow needs its own
        per-dispute slot that grows on every appeal regardless of
        which side filed it. `capAtRaiseWei` snapshots the per-listing
        perfect-trust cap at raise time so reputation contributions
        in `settleAtRuling` are stable across appeals.

### buyerCourtStakeWei

```solidity
mapping(uint256 => uint128) buyerCourtStakeWei
```

### capAtRaiseWei

```solidity
mapping(uint256 => uint128) capAtRaiseWei
```

### RoundContribution

Per-round appeal contributions. `ownTopUpWei` flows with the
        appellant's stake (refunds with their side); `contingentTo-
        OpponentWei` sits in the opposing side and refunds to the
        appellant only if they are the final loser (game-theory.md
        §"Appeals" contingent-contribution rule).

```solidity
struct RoundContribution {
  address appellant;
  uint128 ownTopUpWei;
  uint128 contingentToOpponentWei;
}
```

### appealContributions

```solidity
mapping(uint256 => mapping(uint8 => struct FHEListingsGate.RoundContribution)) appealContributions
```

### burnerRegistry

```solidity
contract BurnerRegistry burnerRegistry
```

Registry resolving a burner EOA to the wallet that authorised it.
        Consulted by `createListing` to scope the FHE ACL grant (and
        the publisher identity) to the underlying wallet rather than
        the calling `BurnerProxy`. See M4 in
        `LISTING_FLOW_ROADMAP.md`.

### ethPriceUsd8Dec

```solidity
uint256 ethPriceUsd8Dec
```

M16.1: 8-decimal USD price of 1 ETH used to convert
        priceCentsUSD → wei for listing purchase and create-time
        snapshot. Was a `private constant`; now a storage var seeded
        from the constructor and mutable via `setEthPriceUsd` (OG-only).
        Settlement reads the frozen `snapshotCourtCostWei` /
        `snapshotDeterrenceWei`, never this live price, so the setter
        cannot perturb in-flight dispute payouts — it exists only to
        demonstrate that drift-immunity (M16.4 case 10).

### disputeWindow

```solidity
uint64 disputeWindow
```

M16.1: deploy-configurable court windows + finality block-deltas
        (production defaults: 24h dispute-raise window, 24h appeal
        window, +4 safe-finality blocks, +64 hard-finality blocks). The
        e2e stack deploys short windows so the full lifecycle runs in
        real time on live Sepolia. Immutable: frozen at deploy, never
        mutated (unlike the ETH price, which has a setter).

### appealWindow

```solidity
uint48 appealWindow
```

### safeFinalityBlocks

```solidity
uint64 safeFinalityBlocks
```

### hardFinalityBlocks

```solidity
uint64 hardFinalityBlocks
```

### constructor

```solidity
constructor(uint64 _disputeWindow, uint48 _appealWindow, uint64 _safeFinalityBlocks, uint64 _hardFinalityBlocks, uint256 _ethPriceUsd8Dec) public
```

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeWindow | uint64 | Seconds a buyer has to raise a dispute after                            purchase (threaded into `createEscrow`). |
| _appealWindow | uint48 | Seconds the appeal/retrial window stays open                            (threaded into `EscrowLib.resolveDispute`). |
| _safeFinalityBlocks | uint64 | Block-delta for SafeFinality content release. |
| _hardFinalityBlocks | uint64 | Block-delta for HardFinality content release. |
| _ethPriceUsd8Dec | uint256 | Initial 8-decimal USD price of 1 ETH                            (production default `2000_00000000`). |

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

### BurnerNotRegistered

```solidity
error BurnerNotRegistered()
```

Reverted when `createListing` cannot resolve a wallet for the
        calling `BurnerProxy` — either no registry is wired up, the
        caller is not a `BurnerProxy`, or its burner was never
        registered. M4: the resolver is mandatory.

### InvalidBurnerRegistry

```solidity
error InvalidBurnerRegistry()
```

Reverted when the OG attempts to wire a zero address as the
        burner registry.

### RegistryAlreadySet

```solidity
error RegistryAlreadySet()
```

Reverted when `setBurnerRegistry` is called after the registry
        is already set. Pinning the registry pointer is the
        non-upgradeable anchor that protects the FHE ACL recipient
        from a compromised OG key.

### InvalidManifestId

```solidity
error InvalidManifestId()
```

Reverted when `createListing` is called with `manifestId` set
        to `bytes32(0)`. The on-chain commitment to the off-chain
        bundle is mandatory.

### NotPublisher

```solidity
error NotPublisher()
```

Reverted by `delistListing` when the resolved wallet behind
        `msg.sender` does not match `listing.publisher`. Only the
        original publisher's burner proxy can delist.

### HasLiveEscrows

```solidity
error HasLiveEscrows()
```

Reverted by `delistListing` when the listing still has at least
        one in-flight escrow. Per spec §3.2 a buyer mid-purchase must
        not have the seller's stake yanked out from under them.

### OnlyLosingPartyMayAppeal

```solidity
error OnlyLosingPartyMayAppeal()
```

Reverted by `appeal` when the calling wallet is not the loser
        of the prior majority verdict. Only the losing party can
        extend a majority verdict by appealing (game-theory.md
        §"Appeals").

### OnlyBuyerCanAppealTie

```solidity
error OnlyBuyerCanAppealTie()
```

Reverted by `appeal` when the buyer-only tie path is invoked
        by a wallet that is not the buyer (publisher cannot tie-
        appeal — game-theory.md §"Appeals" buyer-only tie rule).

### InvalidAppealStake

```solidity
error InvalidAppealStake()
```

Reverted by `appeal` when `msg.value` does not equal the
        round-specific stake returned by `appealCost`.

### AppealWindowClosed

```solidity
error AppealWindowClosed()
```

Reverted by `appeal` when the 24h appeal window has closed.

### NotInAppealableState

```solidity
error NotInAppealableState()
```

Reverted by `appeal` when the escrow is not in a state that
        accepts appeals (`AwaitingRetrial` for tie, `AwaitingFinaliz-
        ation` for majority).

### AppealWindowStillOpen

```solidity
error AppealWindowStillOpen()
```

Reverted by `finalizeIfAppealWindowClosed` /
        `executeAppealFallback` when the 24h appeal window has not
        expired yet.

### NotAtFallbackTrigger

```solidity
error NotAtFallbackTrigger()
```

Reverted by `executeAppealFallback` when the dispute did not
        reach the 2-round no-majority precondition.

### isOg

```solidity
modifier isOg()
```

### setArbitrator

```solidity
function setArbitrator(address _arbitrator) external
```

### setEthPriceUsd

```solidity
function setEthPriceUsd(uint256 _ethPriceUsd8Dec) external
```

M16.1: update the live ETH/USD price (8 decimals). OG-only.
        Only `createListing` (snapshotting fresh costs) and `buyListing`
        (computing the purchase price) read it; every dispute payout
        reads the per-listing snapshot frozen at create time, so this
        setter cannot retroactively perturb an in-flight settlement.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _ethPriceUsd8Dec | uint256 | New 8-decimal USD price of 1 ETH. |

### setBurnerRegistry

```solidity
function setBurnerRegistry(address _registry) external
```

Wire the `BurnerRegistry` consulted by `createListing` to
        resolve the wallet behind a calling `BurnerProxy`. OG-gated
        and ONE-SHOT — subsequent calls revert with
        `RegistryAlreadySet`. The registry pointer is the
        non-upgradeable anchor for the FHE ACL recipient; allowing a
        hot swap would let a compromised OG key redirect every future
        publisher's listing ACL to an attacker-controlled wallet.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _registry | address | The deployed `BurnerRegistry` singleton. |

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

### CopyPurchased

```solidity
event CopyPurchased(address buyer, uint64 listingIdx, uint256 escrowId)
```

Emitted on every purchase. `buyer` is indexed so B2 can
        enumerate a wallet's purchases; `escrowId` lets the buyer track
        the resulting escrow without brute-scanning every escrow.

### ListingSold

```solidity
event ListingSold(uint64 listingIdx)
```

Emitted when a listing's last copy sells (status → Sold).

### ListingDelisted

```solidity
event ListingDelisted(uint64 listingIdx)
```

Emitted when a publisher delists an Active listing.

### StakedAtCreate

```solidity
event StakedAtCreate(uint64 listingIdx, address publisher, uint256 stakedWei)
```

Per-listing stake lifecycle (STAKE_REDESIGN_SPEC.md §3). The
        pre-redesign StakeDeposited / Withdrawn / Locked / Unlocked
        event ideas are obsolete once the publisher-wide pool is removed
        in SR1.

### StakeToppedUp

```solidity
event StakeToppedUp(uint64 listingIdx, address by, uint256 amount)
```

### StakeRefundedOnDelist

```solidity
event StakeRefundedOnDelist(uint64 listingIdx, address publisher, uint256 refundedWei)
```

### StakeRefundedOnSoldOut

```solidity
event StakeRefundedOnSoldOut(uint64 listingIdx, address publisher, uint256 refundedWei)
```

### StakeSlashed

```solidity
event StakeSlashed(uint64 listingIdx, uint256 escrowId, uint256 slashedWei)
```

Buyer-wins settlement: publisher stake slashed to jurors +
        platform (NEVER to the buyer — the wallet-only-payout invariant
        forbids party-to-party transfers). `escrowId` is the indexer
        join key; the winning buyer is recoverable via CopyPurchased /
        EscrowResolved. `slashedWei` can be 0 when an under-staked
        publisher's stake was already exhausted.

### BuyerFeeSlashed

```solidity
event BuyerFeeSlashed(uint64 listingIdx, uint256 escrowId, uint256 slashedWei)
```

Seller-wins settlement: the buyer's dispute fee slashed to
        jurors + platform (symmetric to StakeSlashed).

### RetrialTriggered

```solidity
event RetrialTriggered(uint256 escrowId, uint256 disputeId)
```

A no-majority verdict landed the escrow in AwaitingRetrial,
        opening the 24h retrial / tie-appeal window.

### DefaultFinalized

```solidity
event DefaultFinalized(uint256 escrowId)
```

The buyer abandoned the dispute and the escrow was force-
        finalized (seller-wins default). Replaces the old
        `Ruling(_, 0, 1)` overload that collided with disputeID 0.

### FallbackSettled

```solidity
event FallbackSettled(uint256 escrowId, uint256 disputeId)
```

Two-round no-majority fallback: the listing price was split
        50/50, every court stake refunded, nothing routed to platform.

### createListing

```solidity
function createListing(bytes32 title, uint64 priceCentsUSD, enum FHEListingsGate.NumCopiesCategory copies, enum FHEListingsGate.ReleaseStrategy releaseStrategy, uint64 numCopies, externalEuint128 inputKeyCt, bytes inputProof, bytes12 iv, bytes32 manifestId, string metaEvidenceURI) external payable
```

### _resolveWallet

```solidity
function _resolveWallet() internal view returns (address wallet)
```

Resolve the wallet that owns the burner controlling
        `msg.sender` (a `BurnerProxy`). Reverts with
        `BurnerNotRegistered` if the registry is unset, the caller is
        not a proxy, or its burner has no recorded owner.

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| wallet | address | The wallet authorised at registry time. |

### _capWei

```solidity
function _capWei(struct FHEListingsGate.Listing listing) internal view returns (uint128)
```

Per-listing perfect-trust cap used to bound the on-chain slash
        (in `rule`) and the reputation increment (passed to EscrowLib)
        per game-theory.md §"On the workings of trust value".

### topUpStake

```solidity
function topUpStake(uint64 listingIdx) external payable
```

Add `msg.value` to the per-listing stake on an Active listing.
        Callable by anyone — a top-up only raises the buyer-visible
        guarantee (spec §3.2). Active-only per spec §7 Q1 (top-up on
        Sold listings would muddle the sold-out refund accounting in
        `_unlockStake`). SR3: a top-up that pushes an under-staked
        listing past `snapshotCourtCostWei + snapshotDeterrenceWei`
        promotes the node from sentinel 3 to sentinel 0.

### delistListing

```solidity
function delistListing(uint64 listingIdx) external
```

Delist an Active listing owned by the caller's resolved wallet.
        Reverts when `liveEscrowCount > 0` so buyers mid-purchase keep
        their guarantee. Refunds `stakedWei` directly to `msg.sender`
        via a low-level `.call` so the bundled
        `BurnerProxy.executeBatch([delistListing, createListing])` flow
        can fund the new listing from the proxy's intermediate balance
        (spec §3.2.1 — the single wallet-only-payout-invariant
        exception alongside the buyer-wins/sold-out paths that use
        pendingWithdrawals).

### buyListing

```solidity
function buyListing(uint64 listingIdx) external payable
```

### raiseDispute

```solidity
function raiseDispute(uint256 escrowId, enum JurorCourt.CourtTier tier) external payable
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

Settle the per-listing escrow counter. On the last in-flight
        escrow of a Sold listing, refunds whatever survived `rule`'s
        buyer-wins slash to the publisher's pendingWithdrawals (the
        sold-out refund path per spec §3.1.6).

### rule

```solidity
function rule(uint256 _disputeID, uint256 _ruling) external
```

ERC-792 ruling callback. SR5 defers settlement: the escrow
        lands in a holding status (`AwaitingRetrial` on no-majority,
        `AwaitingFinalization` on majority) with a 24h appeal window.
        Funds and reputation flips happen in
        `finalizeIfAppealWindowClosed`, `triggerDefaultFinalization`,
        or `executeAppealFallback` once the window closes.

### appeal

```solidity
function appeal(uint256 escrowId, enum JurorCourt.CourtTier newTier) external payable
```

File an appeal on a dispute in its 24h appeal window.
        Majority-verdict path (loser-only): caller's resolved wallet
        must equal the prior-round loser; `msg.value` must equal the
        round-specific cost (`2× / 4× snapshotCourtCostWei`). Half
        tops up the appellant's own court-stake side; the other half
        is a contingent contribution to the opposing side that
        refunds only if the appellant is the final loser.
        Tie / no-majority path (buyer-only): `msg.value` must be 0;
        stakes carry over and no `RoundContribution` is written.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| escrowId | uint256 | The disputed escrow. |
| newTier | enum JurorCourt.CourtTier | v1 ABI-prep only — cross-tier escalation is degenerate                 in v1; the JurorCourt reverts non-Small at the                 surfaced extraData decode. |

### finalizeIfAppealWindowClosed

```solidity
function finalizeIfAppealWindowClosed(uint256 escrowId) external
```

Settle a majority verdict whose 24h appeal window has closed
        without an appeal. Callable by anyone (no gating —
        identical to `triggerDefaultFinalization`'s caller policy).
        Applies the contingent-refund walk to the final ruling.

### executeAppealFallback

```solidity
function executeAppealFallback(uint256 escrowId) external
```

Final 50/50 fallback when two consecutive rounds produced no
        majority and the 24h appeal window on the second has closed.
        Splits `escrow.amount` evenly between buyer and publisher;
        refunds every court-cost stake to whoever paid it (including
        contingent contributions, which are 0 on the tie path);
        platform balance is intentionally untouched per game-theory.md
        §"Appeals" closing paragraph — this is the equilibrium that
        disincentivises griefing the appeal path.

### _applyContingentSettlement

```solidity
function _applyContingentSettlement(uint256 escrowId, uint64 listingIdx, uint256 disputeID, struct FHEListingsGate.Listing listing, address buyer, uint256 ruling, address[] majority) internal
```

Settle helper: the contingent-refund walk + juror/platform
        routing for `finalizeIfAppealWindowClosed`. Kept separate so
        the body of finalize fits inside the stack-depth budget after
        the local snapshots.

### _disputeIdForEscrow

```solidity
function _disputeIdForEscrow(uint256 escrowId) internal view returns (uint256)
```

### _disputeAppealRound

```solidity
function _disputeAppealRound(uint256 disputeID) internal view returns (uint8)
```

### DefaultFinalizationOnlyIfNoDispute

```solidity
error DefaultFinalizationOnlyIfNoDispute()
```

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

### getListing

```solidity
function getListing(uint64 idx) public view returns (struct FHEListingsGate.Listing)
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
| nodeIdxStart | uint64 | The starting node index (typically a sentinel: 0 unsold, 1 sold, 2 delisted, 3 under-staked active). |
| cnt | uint16 | Maximum number of listings to return (capped at MAX_LISTINGS_IN_FETCH). |
| isSearchDirectionPast | bool | If true, walks `prev` (newest-first when starting from a sentinel head);                              if false, walks `next` (oldest-first). |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| listingsOut | struct FHEListingsGate.Listing[] | The fetched Listing structs, in traversal order. |
| idxsOut | uint64[] | Parallel array of indices into the `listings` storage array; `idxsOut[i]`                 is the canonical `listingIdx` for `listingsOut[i]` and can be passed to                 `buyListing`. |

