# Solidity API

## FHEListingsGate

This contract guards listings and releases them upon purchase.

### listings

```solidity
struct Listing[] listings
```

### buyerToBlockNumberAtSale

```solidity
mapping(uint64 => mapping(address => uint64)) buyerToBlockNumberAtSale
```

M21.1: made `public` so the frontend can read the real purchase
        block for the finality countdown on reload (instead of a 0
        placeholder). Value is unchanged — still the canonical block the
        duplicate-buy guard and `allowBuyerToAccess` finality-gating
        depend on.

### buyerListingEscrowIdPlusOne

```solidity
mapping(uint64 => mapping(address => uint256)) buyerListingEscrowIdPlusOne
```

M21.1: `(listingIdx, buyer) -> escrowId + 1` (0 = no purchase,
        same `+1` sentinel as `escrowDispute`) so the frontend can
        restore a buyer's escrowId for a listing on reload (M21.2 site 2)
        without scanning logs.

### Publisher

//////////////////////////////////////////
                PUBLISHER
//////////////////////////////////////////

```solidity
struct Publisher {
  address selfAddress;
  bytes32 profileManifestId;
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

### escrowDispute

```solidity
mapping(uint256 => uint256) escrowDispute
```

Reverse lookup, stored as `disputeId + 1` so the default 0
        disambiguates "no dispute" from "disputeId 0". Set at
        `raiseDispute` time; consumed by SR5 appeal/finalize paths.
        M21.1: made `public` — it is the dispute-UI keystone the frontend
        reads to resolve an escrow's disputeId without scanning logs.

### wasFallback

```solidity
mapping(uint256 => bool) wasFallback
```

M21.1: set true in `executeAppealFallback`'s 50/50 terminal so
        the frontend can distinguish a 2-round no-majority fallback from
        a genuine publisher win — both land on the shared
        `DisputeEndedPublisherWon` status. Default false on every
        majority-settled escrow (M21.2 site 6).

### publisherCourtStakeWei

```solidity
mapping(uint256 => uint128) publisherCourtStakeWei
```

SR5 court-stake bookkeeping. The publisher's and buyer's
        courtCost-side balances are tracked per-escrow because
        `listing.stakedWei` is shared across concurrent escrows on
        N/Infinite-copy listings — each escrow needs its own
        per-dispute slot that grows on every appeal regardless of
        which side filed it.

        M22.3 (M6): the raise-time perfect-trust cap snapshot
        (`capAtRaiseWei`) is retired — reputation now credits the
        buy-time `escrow.reservedCoverageWei` snapshot directly, so no
        separate raise-time mapping is needed.

        M22.2a (H2): the publisher's *appeal-held* ETH (own appeal
        top-ups + a buyer appellant's contingent contribution to the
        publisher side) is now de-shared into `publisherAppealHeldWei`
        below — it is per-escrow and never co-mingled with the shared
        base. `listing.stakedWei` therefore carries **base deterrence
        stake only** (the §3.1.5-diluted slot), so a settlement of one
        disputed escrow can no longer drain another's appeal funds.
        The buyer side already lives in `buyerCourtStakeWei` (real
        buyer-deposited ETH, per-escrow); this is its publisher mirror.

### buyerCourtStakeWei

```solidity
mapping(uint256 => uint128) buyerCourtStakeWei
```

### publisherAppealHeldWei

```solidity
mapping(uint256 => uint128) publisherAppealHeldWei
```

M22.2a (H2): per-escrow publisher appeal ETH held (own appeal
        top-ups + buyer-appellant contingents to the publisher side).
        Mirror of `buyerCourtStakeWei`. Credited in `appeal`, drained in
        `_applyContingentSettlement` / `executeAppealFallback`. Keeps
        appeal funds out of the shared `listing.stakedWei` (spec §H2).

### reservedStakeWei

```solidity
mapping(uint64 => uint128) reservedStakeWei
```

M22.3 (M-COVER): per-listing aggregate of the coverage reserved
        to live escrows — `Σ escrow.reservedCoverageWei` over that
        listing's open escrows (spec §2.1). `buyListing` reserves the
        buyer's granted floor here and `_unlockStake` releases it on the
        terminal path. Invariant maintained everywhere:
        `reservedStakeWei[idx] ≤ listings[idx].stakedWei`, so the
        settlement slash cap can never draw a concurrent escrow's
        reserved base. NOT a solvency value-equation summand — it
        partitions existing staked ETH (spec §4 trap #3).

### publisherLockedStakeWei

```solidity
mapping(address => uint256) publisherLockedStakeWei
```

M22.4 (M-REP): O(1) per-publisher aggregate of currently-locked
        stake — `Σ listing.stakedWei` over that publisher's listings.
        Maintained at EVERY `stakedWei` mutation (create, topUp, delist,
        sold-out refund, settlement slash, appeal-fallback zero), keyed by
        `listing.publisher` (= wallet, sealed by `_resolveWallet` at
        create). `getTrustValue` caps the displayed reputation term at
        `min(R_n, this)`: a publisher cannot display reputation they no
        longer back with slashable capital — kills the H1 farm-then-reclaim
        (reclaim → aggregate drops → trust drops) and fixes H4's multi-copy
        overstatement (a sold-out copy refunds its stake, uncovering its
        rep). NOT a solvency value-equation summand — a derived aggregate,
        asserted for consistency only (spec §4 trap #5).

### appealContributions

```solidity
mapping(uint256 => mapping(uint8 => struct RoundContribution)) appealContributions
```

Per-round appeal contributions. The `RoundContribution` type
        moved to `GateTypes.sol` in M26.0b (shared with `SettlementLib`).
        `ownTopUpWei` flows with the appellant's stake (refunds with
        their side); `contingentToOpponentWei` sits in the opposing side
        and refunds to the appellant only if they are the final loser
        (game-theory.md §"Appeals" contingent-contribution rule).

### burnerRegistry

```solidity
contract BurnerRegistry burnerRegistry
```

Registry resolving a burner EOA to the wallet that authorised it.
        Consulted by `createListing` to scope the FHE ACL grant (and
        the publisher identity) to the underlying wallet rather than
        the calling `BurnerProxy`. See M4 in
        `LISTING_FLOW_ROADMAP.md`.

### burnerProxyFactory

```solidity
contract BurnerProxyFactory burnerProxyFactory
```

M26.0 (C1): canonical-proxy authenticator for `_resolveWallet`.
        `_resolveWallet` reads the self-reported `burner()` off
        `msg.sender`, so without this check ANY contract that returns a
        victim's burner EOA could impersonate that wallet and drain its
        listing stake (`delistListing`). The factory's
        `predictProxyAddress(burnerEOA)` is the deterministic CREATE2
        address the canonical `BurnerProxy` must live at; gating
        `msg.sender` against it rejects any non-canonical caller. Wired
        one-shot by `setBurnerProxyFactory` (OG-gated, mirroring
        `setBurnerRegistry`), appended at the END of storage to preserve
        the existing layout.

### priceFeed

```solidity
contract AggregatorV3Interface priceFeed
```

M25.0: live ETH/USD price source — a Chainlink `AggregatorV3`
        feed (8-decimal USD per ETH), read on every `createListing`
        (create-time snapshot) and `buyListing` (live price). Replaces
        the admin-set `ethPriceUsd8Dec` scalar + its `setEthPriceUsd`
        setter (M16.1/M22.0), so the displayed price (the frontend reads
        `currentEthPriceUsd8Dec()`) and the settlement price can no longer
        drift apart, and there is no admin price path left to perturb it.
        Chainlink ETH/USD is already 8-dec → maps 1:1 onto the old scalar
        (no rescale). Settlement still reads the frozen per-listing
        `snapshotCourtCostWei` / `snapshotDeterrenceWei`, never this live
        feed, so in-flight dispute payouts are unaffected by a price move.
        Immutable: wired once at deploy (Sepolia ETH/USD on testnet; a
        `MockV3Aggregator` on localhost/hardhat — see `deploy/deploy.ts`).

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
constructor(uint64 _disputeWindow, uint48 _appealWindow, uint64 _safeFinalityBlocks, uint64 _hardFinalityBlocks, address _priceFeed) public
```

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeWindow | uint64 | Seconds a buyer has to raise a dispute after                            purchase (threaded into `createEscrow`). |
| _appealWindow | uint48 | Seconds the appeal/retrial window stays open                            (threaded into `EscrowLib.resolveDispute`). |
| _safeFinalityBlocks | uint64 | Block-delta for SafeFinality content release. |
| _hardFinalityBlocks | uint64 | Block-delta for HardFinality content release. |
| _priceFeed | address | M25.0: Chainlink ETH/USD `AggregatorV3` feed                            (8-decimal USD per ETH). Sepolia ETH/USD on                            testnet; a `MockV3Aggregator` on localhost. |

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

### SelfPurchase

```solidity
error SelfPurchase()
```

M26.1 (Finding 4): reverted by `buyListing` when the caller is
        the listing's own publisher — closes the self-purchase rating
        sybil (self-buy → self-approve → self-rate).

### ListingIsSoldOut

```solidity
error ListingIsSoldOut()
```

### CoverageBelowFloor

```solidity
error CoverageBelowFloor()
```

M22.3 (M-COVER): `buyListing` slippage guard — the buyer's
        `minCoverageWei` floor exceeds the currently-grantable coverage
        (`min(freeStake, snapshotCourtCost + snapshotDeterrence)`).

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

### CantFetchMoreEscrowsThan

```solidity
error CantFetchMoreEscrowsThan(uint16)
```

M21.1: reverted by `getBuyerEscrows` when the requested page
        `count` is 0 or exceeds `MAX_BUYER_ESCROWS_IN_FETCH`.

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

### FactoryAlreadySet

```solidity
error FactoryAlreadySet()
```

M26.0 (C1): reverted by `setBurnerProxyFactory` once the factory
        pointer is wired. One-shot for the same reason as
        `RegistryAlreadySet` — the factory is the auth anchor for
        `_resolveWallet`, so a hot swap would let a compromised OG key
        re-point the canonical-proxy check.

### InvalidBurnerProxyFactory

```solidity
error InvalidBurnerProxyFactory()
```

M26.0 (C1): reverted by `setBurnerProxyFactory` on a zero
        address — the factory is mandatory for the `_resolveWallet`
        canonical-proxy gate.

### NotCanonicalProxy

```solidity
error NotCanonicalProxy()
```

M26.0 (C1): reverted by `_resolveWallet` when `msg.sender` is not
        the canonical `BurnerProxy` for the burner it self-reports — i.e.
        `msg.sender != burnerProxyFactory.predictProxyAddress(burner())`.
        Closes the unauthenticated-impersonation hole (any contract could
        otherwise return a victim's burner EOA and drain its stake).

### ArbitratorAlreadySet

```solidity
error ArbitratorAlreadySet()
```

M22.0 (M3): reverted when `setArbitrator` is called after the
        arbitrator is already wired. `escrow.arbitrator` is snapshotted
        at buy and `resolveDispute` checks against it, so swapping the
        arbitrator once escrows exist would brick their resolution —
        the pointer is one-shot, mirroring `RegistryAlreadySet`.

### InvalidArbitrator

```solidity
error InvalidArbitrator()
```

M22.0 (M3): reverted when `setArbitrator` is wired to the zero
        address — the court is mandatory for any dispute path.

### EthPriceOutOfBounds

```solidity
error EthPriceOutOfBounds()
```

M22.0 (M4): reverted by `_ethPriceUsd8Dec()` when the Chainlink
        feed answer is outside `[MIN_ETH_PRICE_USD_8_DEC,
        MAX_ETH_PRICE_USD_8_DEC]`. A zero (or absurd) price would brick
        every buy/create via the `weiPerCent = 1e24 / price` divide.

### StalePriceFeed

```solidity
error StalePriceFeed()
```

M25.0: reverted by `_ethPriceUsd8Dec()` when the latest Chainlink
        round is older than `MAX_PRICE_STALENESS` — the feed is frozen /
        dead and the price cannot be trusted for a buy/create.

### InvalidPriceFeed

```solidity
error InvalidPriceFeed()
```

M25.0: reverted when the price feed is wired to the zero address
        (constructor) or returns a non-positive answer / uninitialized
        round (`_ethPriceUsd8Dec()`).

### DisputeNotLive

```solidity
error DisputeNotLive()
```

M25.0: reverted by `submitEvidence` when the escrow is not in a
        live-dispute state (`InDispute` / `AwaitingRetrial` /
        `AwaitingFinalization`). Evidence is meaningless before a dispute
        exists or after it has settled (Kleros / ERC-1497 alignment).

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

### EmptyEvidence

```solidity
error EmptyEvidence()
```

Reverted by `raiseDispute` when `evidenceURI` is empty. A
        dispute must carry a stated claim (ERC-1497 evidence URI) so the
        court and the publisher have something concrete to rule on /
        rebut. Evidence stays emit-only (no on-chain storage); the
        in-app read is the bounded `Evidence`-log scan (M23.9).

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

Wire the `JurorCourt` arbitrator. OG-gated and ONE-SHOT (M22.0
        / M3) — `escrow.arbitrator` is snapshotted at buy time and
        `resolveDispute` checks against it, so swapping the arbitrator
        after escrows exist would brick their resolution. Mirrors the
        `setBurnerRegistry` guard pair (`ArbitratorAlreadySet` once set,
        `InvalidArbitrator` on a zero address).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _arbitrator | address | The deployed `JurorCourt`. |

### _ethPriceUsd8Dec

```solidity
function _ethPriceUsd8Dec() internal view returns (uint256)
```

M25.0: read the live ETH/USD price (8-decimal USD per ETH) from
        the Chainlink feed, reverting on a non-positive answer / unset
        round (`InvalidPriceFeed`), a stale round (`StalePriceFeed`,
        > `MAX_PRICE_STALENESS`), or a value outside the sane
        `[MIN, MAX]` band (`EthPriceOutOfBounds`). `createListing`
        snapshots it at create time; `buyListing` recomputes the live
        purchase price from it. Dispute payouts read the per-listing
        snapshot, never this — so a price move cannot perturb an
        in-flight settlement.

### currentEthPriceUsd8Dec

```solidity
function currentEthPriceUsd8Dec() external view returns (uint256)
```

M25.0: the live Chainlink ETH/USD price (8-decimal USD per ETH)
        the contract will charge on `buyListing` and snapshot on
        `createListing`. The frontend reads THIS getter (was the
        `ethPriceUsd8Dec` storage getter) so the displayed price equals
        the settlement price — no static / admin-set drift. Reverts on a
        stale / out-of-band / invalid feed (see `_ethPriceUsd8Dec`).

### _requireSaneEthPrice

```solidity
function _requireSaneEthPrice(uint256 priceUsd8Dec) internal pure
```

M22.0 (M4): revert unless `priceUsd8Dec` is within the sane
        `[MIN_ETH_PRICE_USD_8_DEC, MAX_ETH_PRICE_USD_8_DEC]` band. The
        non-zero floor guards `weiPerCent = 1e24 / price` against a
        div-by-zero brick (and against a wildly-wrong feed value
        exploding the wei conversion).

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

### setBurnerProxyFactory

```solidity
function setBurnerProxyFactory(address _factory) external
```

M26.0 (C1): wire the `BurnerProxyFactory` that `_resolveWallet`
        uses to authenticate the calling proxy as canonical. OG-gated
        and ONE-SHOT — subsequent calls revert `FactoryAlreadySet`,
        mirroring `setBurnerRegistry`. The factory address is part of
        every proxy's CREATE2 prediction, so it is the non-upgradeable
        auth anchor; a hot swap would let a compromised OG key re-point
        the canonical-proxy gate.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _factory | address | The deployed `BurnerProxyFactory` singleton. |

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

### setProfileManifest

```solidity
function setProfileManifest(bytes32 manifestId) external
```

Point the caller's publisher record at an off-chain profile
        manifest (Arweave/ANS-104 id). Keyed by `msg.sender` — consistent
        with `getSelfPublisherProfile` — and deliberately NOT
        burner-proxy-routed: the profile is public, so it needs no
        BurnerProxy in its path (unlike `createListing` / `castVote`).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| manifestId | bytes32 | the profile manifest pointer (bytes32(0) clears it). |

### getPublisherProfile

```solidity
function getPublisherProfile(address publisher) external view returns (address selfAddress, bytes32 profileManifestId, uint64[] listingsIdxs)
```

Address-keyed read backing the public `/user/:address` profile
        page (M23.10): returns the profile pointer plus the full listing
        gallery in one call.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| publisher | address | the publisher address to look up. |

### addSelfPublisher

```solidity
function addSelfPublisher() public
```

### PublisherProfileUpdated

```solidity
event PublisherProfileUpdated(address publisher, bytes32 manifestId)
```

M23.1: emitted when a publisher repoints their off-chain profile manifest.

### ListingPosted

```solidity
event ListingPosted(address publisher, uint64 listingIdx, enum ReleaseStrategy releaseStrategy, uint64 priceCentsUSD, enum NumCopiesCategory copies, uint64 numCopies, uint64 blockTimestampWhenPosted)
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
function createListing(bytes32 title, uint64 priceCentsUSD, enum NumCopiesCategory copies, enum ReleaseStrategy releaseStrategy, uint64 numCopies, externalEuint128 inputKeyCt, bytes inputProof, bytes12 iv, bytes32 manifestId, string metaEvidenceURI) external payable
```

### _resolveWallet

```solidity
function _resolveWallet() internal view returns (address wallet)
```

Resolve the wallet that owns the burner controlling
        `msg.sender` (a `BurnerProxy`). Reverts with
        `BurnerNotRegistered` if the registry is unset or the burner
        has no recorded owner, and with `NotCanonicalProxy` (M26.0,
        C1) if `msg.sender` is not the factory's canonical proxy for
        the burner it self-reports; a non-proxy caller reverts on the
        `burner()` call itself.

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| wallet | address | The wallet authorised at registry time. |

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
function buyListing(uint64 listingIdx, uint128 minCoverageWei) external payable
```

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| listingIdx | uint64 |  |
| minCoverageWei | uint128 | M22.3 (M-COVER) buyer's demanded coverage floor —        the seller-side capital a winning buyer is guaranteed to be able        to draw on a dispute (`courtCost + deterrence` slash-worth). The        reserve-or-revert guard below grants exactly this much, keyed on        the listing (not the buyer), so it holds on the proxy-buy path        (`escrow.buyer == proxy`). Pass `0` to opt into shared coverage        (no reservation; builds zero reputation, spec §2.1/§2.2). |

### raiseDispute

```solidity
function raiseDispute(uint256 escrowId, enum JurorCourt.CourtTier tier, string evidenceURI) external payable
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

Final 50/50 fallback for an abandoned `AwaitingRetrial` whose
        appeal window has closed without a further appeal — at appeal
        round 1 (M22.2b/H3) or round 2. Splits `escrow.amount` evenly
        between buyer and publisher; refunds every court-cost stake to
        whoever paid it (including contingent contributions, which are
        0 on the all-tie path); platform balance is intentionally
        untouched per game-theory.md §"Appeals" closing paragraph — this
        is the equilibrium that disincentivises griefing the appeal path.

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

### getListingRating

```solidity
function getListingRating(uint64 listingIdx) external view returns (uint256 sum, uint256 count)
```

M23.0: the per-listing average-rating aggregate — a soft,
        supplementary trust signal (game-theory.md §"On the workings of
        trust value"), distinct from the hard `getTrustValue` coverage
        metric. Accumulated only on the RATED success path
        (`EscrowLib.approveDelivery`); auto-settled deals (the 255
        sentinel) and disputed sales contribute nothing, so `count` is
        the number of genuine 0–10 ratings. The frontend renders
        `sum / count`. Reads the delegatecall-linked `escrowState` slot
        directly, exactly as `getTrustValue` reads `publisherStakeOnSuccess`.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| listingIdx | uint64 | the listing index (== `escrow.itemIdx`). |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| sum | uint256 | the running sum of all 0–10 ratings on this listing. |
| count | uint256 | the number of rated, approved deals on this listing. |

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
function getListing(uint64 idx) public view returns (struct Listing)
```

### getListings

```solidity
function getListings(uint64 nodeIdxStart, uint16 cnt, bool isSearchDirectionPast) public view returns (struct Listing[] listingsOut, uint64[] idxsOut)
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
| listingsOut | struct Listing[] | The fetched Listing structs, in traversal order. |
| idxsOut | uint64[] | Parallel array of indices into the `listings` storage array; `idxsOut[i]`                 is the canonical `listingIdx` for `listingsOut[i]` and can be passed to                 `buyListing`. |

### sentinelLength

```solidity
function sentinelLength(uint8 listId) external view returns (uint64)
```

M24.6 (S3): the live number of listings in a sentinel's list.
        Passthrough to the `internal` lib view (`linkedListings` is
        `private`). Powers the frontend "showing X of Y" total, the
        pagination terminal condition, the under-staked count, and the
        publisher-gallery total (all consumed in M24.7).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| listId | uint8 | 0 unsold, 1 sold, 2 delisted, 3 under-staked active        (reverts `SentinelIdxOOB` for `listId >= 4`). |

### getBuyerPurchaseCount

```solidity
function getBuyerPurchaseCount(address buyer) external view returns (uint256)
```

M21.1: number of escrows (purchases) the buyer holds. Backs the
        frontend "all my purchases" enumeration (M21.2 site 1).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| buyer | address | The buyer wallet (the `msg.sender` of each `buyListing`). |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| [0] | uint256 | The length of the buyer's escrow index. |

### getBuyerEscrows

```solidity
function getBuyerEscrows(address buyer, uint256 start, uint256 count) external view returns (uint256[] out)
```

M21.1: a page of the buyer's escrowIds, oldest-first (append
        order). Mirrors the `getListings` capped-fetch idiom.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| buyer | address | The buyer wallet. |
| start | uint256 | Index into the buyer's escrow array to start from; `start >=              length` returns an empty array (not a revert). |
| count | uint256 | Maximum number of escrowIds to return, capped at              `MAX_BUYER_ESCROWS_IN_FETCH` (0 or above-cap reverts). |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| out | uint256[] | The escrowIds in `[start, start + count)` clamped to length. |

### getListingEscrowCount

```solidity
function getListingEscrowCount(uint64 listingIdx) external view returns (uint256)
```

M24.6 (S2a): number of escrows (purchases) recorded against a
        listing. Backs the publisher dispute surface's deterministic
        per-listing enumeration (M24.7's `findListingEscrows`).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| listingIdx | uint64 | The listing's canonical index. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| [0] | uint256 | The length of the listing's escrow index. |

### getListingEscrows

```solidity
function getListingEscrows(uint64 listingIdx, uint256 start, uint256 count) external view returns (uint256[] out)
```

M24.6 (S2a): a page of a listing's escrowIds, oldest-first
        (append order). Mirrors `getBuyerEscrows` exactly.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| listingIdx | uint64 | The listing's canonical index. |
| start | uint256 | Index into the listing's escrow array to start from; `start              >= length` returns an empty array (not a revert). |
| count | uint256 | Maximum number of escrowIds to return, capped at              `MAX_LISTING_ESCROWS_IN_FETCH` (0 or above-cap reverts). |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| out | uint256[] | The escrowIds in `[start, start + count)` clamped to length. |

