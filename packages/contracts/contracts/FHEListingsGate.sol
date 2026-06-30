// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {AggregatorV3Interface} from "@chainlink/contracts/src/v0.8/interfaces/AggregatorV3Interface.sol";
import {FHE, euint128, externalEuint128} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {DoublyLinkedListingsLib} from "./DoublyLinkedListingsLib.sol";
import {EscrowLib} from "./EscrowLib.sol";
import {IArbitrable} from "./IArbitrable.sol";
import {IArbitrator} from "./IArbitrator.sol";
import {JurorCourt} from "./JurorCourt.sol";
import {BurnerProxy} from "./BurnerProxy.sol";
import {BurnerProxyFactory} from "./BurnerProxyFactory.sol";
import {BurnerRegistry} from "./BurnerRegistry.sol";

interface IJurorCourt is IArbitrator {
    function getJurorPayoutData(
        uint256 disputeID
    ) external view returns (address[] memory majority, address[] memory minority);

    function getAppealRound(uint256 disputeID) external view returns (uint8);

    // M16.1: the v1 fast-lane juror identities. Concrete `JurorCourt` exposes
    // these as public state-variable getters; the gate up-casts via
    // `IJurorCourt(address(arbitratorContract))` to grant each juror FHE ACL
    // on a disputed listing's content key (see `raiseDispute`).
    function admin() external view returns (address);

    function ai1() external view returns (address);

    function ai2() external view returns (address);
}

/// @title FHE gate for listings
///
/// @notice This contract guards listings and releases them upon purchase.
contract FHEListingsGate is ReentrancyGuardTransient, ZamaEthereumConfig, IArbitrable {
    /**
     * //////////////////////////////////////////
     *                  LISTING
     * //////////////////////////////////////////
     */

    using DoublyLinkedListingsLib for DoublyLinkedListingsLib.List;
    // M22.0 (L2): narrowing casts of user-supplied wei revert instead of
    // silently truncating (`msg.value` → uint128, purchase/dispute cost →
    // uint96).
    using SafeCast for uint256;

    DoublyLinkedListingsLib.List private linkedListings;

    enum NumCopiesCategory {
        One,
        N,
        Infinite
    }

    enum ReleaseStrategy {
        SoftFinality,
        SafeFinality,
        HardFinality
    }

    enum ListingStatus {
        Active,
        Sold,
        Delisted
    }

    // prettier-ignore
    // Per-listing stake binding per STAKE_REDESIGN_SPEC.md §3.1.1. `stakedWei`
    // replaces the publisher-wide pool (one stake per listing); the two
    // snapshot fields freeze the dispute-cost split at create time so payouts
    // are immune to runtime drift of ETH_PRICE_IN_USD_8_DECIMALS.
    struct Listing {
        bytes32 title;                       // Slot 0: 32 bytes

        euint128 keyCt;                      // Slot 1: 32 bytes

        address publisher;                   // Slot 2: 20
        bool exists;                         // Slot 2: + 1
        NumCopiesCategory copies;            // Slot 2: + 1
        uint64 numCopies;                    // Slot 2: + 8
        ReleaseStrategy releaseStrategy;     // Slot 2: + 1
        ListingStatus status;                // Slot 2: + 1 = 32 bytes

        uint64 blockTimestampWhenPosted;     // Slot 3: 8
        uint64 priceCentsUSD;                // Slot 3: + 8
        bytes12 iv;                          // Slot 3: + 12 (M4: AES-GCM IV)
        uint32 liveEscrowCount;              // Slot 3: + 4 = 32 bytes

        bytes32 manifestId;                  // Slot 4: ANS-104 manifest commitment

        uint128 stakedWei;                   // Slot 5: 16
        uint128 snapshotCourtCostWei;        // Slot 5: + 16 = 32 bytes

        uint128 snapshotDeterrenceWei;       // Slot 6: 16 (16 bytes reserved)
    }

    Listing[] public listings;

    /// @notice M21.1: made `public` so the frontend can read the real purchase
    ///         block for the finality countdown on reload (instead of a 0
    ///         placeholder). Value is unchanged — still the canonical block the
    ///         duplicate-buy guard and `allowBuyerToAccess` finality-gating
    ///         depend on.
    mapping(uint64 listingIdx => mapping(address buyer => uint64)) public buyerToBlockNumberAtSale;
    mapping(uint64 listingIdx => mapping(address buyer => bool)) private listingReleasedTo;

    /// @notice M21.1: per-buyer escrow index backing the "all my purchases"
    ///         read (M21.2 site 1). Appended in `buyListing`; paged via
    ///         `getBuyerEscrows` / `getBuyerPurchaseCount`.
    mapping(address buyer => uint256[] escrowIds) private buyerEscrows;

    /// @notice M21.1: `(listingIdx, buyer) -> escrowId + 1` (0 = no purchase,
    ///         same `+1` sentinel as `escrowDispute`) so the frontend can
    ///         restore a buyer's escrowId for a listing on reload (M21.2 site 2)
    ///         without scanning logs.
    mapping(uint64 listingIdx => mapping(address buyer => uint256 escrowIdPlusOne))
        public buyerListingEscrowIdPlusOne;

    /// @notice M24.6 (S2a): per-listing escrow index — the deterministic
    ///         counterpart of `buyerEscrows`. Appended in `buyListing`; paged
    ///         via `getListingEscrows` / `getListingEscrowCount`. Backs the
    ///         publisher dispute surface so M24.7 can replace the flaky
    ///         primary-path `findListingEscrows` `getLogs` scan with a getter
    ///         read. (The adjacent `buyerListingEscrowIdPlusOne` is
    ///         single-escrow-per-(listing,buyer), so it does NOT obviate this
    ///         array — multi-copy listings hold many escrows.)
    mapping(uint64 listingIdx => uint256[] escrowIds) private listingEscrows;

    /**
     * //////////////////////////////////////////
     *                 PUBLISHER
     * //////////////////////////////////////////
     */

    struct Publisher {
        address selfAddress;
        // M23.1: pointer to the publisher's off-chain profile manifest (Arweave/
        // ANS-104 id). A full bytes32 slot — set via `setProfileManifest`, read
        // back by the public `/user/:address` profile page (M23.10).
        bytes32 profileManifestId;
        uint64[] listingsIdxs;
    }

    Publisher[] private publishers;
    mapping(address publisherAddress => uint64 publisherIdx) private publisherToIdx;

    /**
     * //////////////////////////////////////////
     *               BUSINESS LOGIC
     * //////////////////////////////////////////
     */

    using EscrowLib for EscrowLib.State;

    EscrowLib.State private escrowState;

    IArbitrator public arbitratorContract;
    mapping(uint256 disputeId => uint256 escrowId) public disputeToEscrow;
    /// @notice Reverse lookup, stored as `disputeId + 1` so the default 0
    ///         disambiguates "no dispute" from "disputeId 0". Set at
    ///         `raiseDispute` time; consumed by SR5 appeal/finalize paths.
    ///         M21.1: made `public` — it is the dispute-UI keystone the frontend
    ///         reads to resolve an escrow's disputeId without scanning logs.
    mapping(uint256 escrowId => uint256 disputeIdPlusOne) public escrowDispute;

    /// @notice M21.1: set true in `executeAppealFallback`'s 50/50 terminal so
    ///         the frontend can distinguish a 2-round no-majority fallback from
    ///         a genuine publisher win — both land on the shared
    ///         `DisputeEndedPublisherWon` status. Default false on every
    ///         majority-settled escrow (M21.2 site 6).
    mapping(uint256 escrowId => bool) public wasFallback;

    /// @notice SR5 court-stake bookkeeping. The publisher's and buyer's
    ///         courtCost-side balances are tracked per-escrow because
    ///         `listing.stakedWei` is shared across concurrent escrows on
    ///         N/Infinite-copy listings — each escrow needs its own
    ///         per-dispute slot that grows on every appeal regardless of
    ///         which side filed it.
    ///
    ///         M22.3 (M6): the raise-time perfect-trust cap snapshot
    ///         (`capAtRaiseWei`) is retired — reputation now credits the
    ///         buy-time `escrow.reservedCoverageWei` snapshot directly, so no
    ///         separate raise-time mapping is needed.
    ///
    ///         M22.2a (H2): the publisher's *appeal-held* ETH (own appeal
    ///         top-ups + a buyer appellant's contingent contribution to the
    ///         publisher side) is now de-shared into `publisherAppealHeldWei`
    ///         below — it is per-escrow and never co-mingled with the shared
    ///         base. `listing.stakedWei` therefore carries **base deterrence
    ///         stake only** (the §3.1.5-diluted slot), so a settlement of one
    ///         disputed escrow can no longer drain another's appeal funds.
    ///         The buyer side already lives in `buyerCourtStakeWei` (real
    ///         buyer-deposited ETH, per-escrow); this is its publisher mirror.
    mapping(uint256 escrowId => uint128) public publisherCourtStakeWei;
    mapping(uint256 escrowId => uint128) public buyerCourtStakeWei;
    /// @notice M22.2a (H2): per-escrow publisher appeal ETH held (own appeal
    ///         top-ups + buyer-appellant contingents to the publisher side).
    ///         Mirror of `buyerCourtStakeWei`. Credited in `appeal`, drained in
    ///         `_applyContingentSettlement` / `executeAppealFallback`. Keeps
    ///         appeal funds out of the shared `listing.stakedWei` (spec §H2).
    mapping(uint256 escrowId => uint128) public publisherAppealHeldWei;

    /// @notice M22.3 (M-COVER): per-listing aggregate of the coverage reserved
    ///         to live escrows — `Σ escrow.reservedCoverageWei` over that
    ///         listing's open escrows (spec §2.1). `buyListing` reserves the
    ///         buyer's granted floor here and `_unlockStake` releases it on the
    ///         terminal path. Invariant maintained everywhere:
    ///         `reservedStakeWei[idx] ≤ listings[idx].stakedWei`, so the
    ///         settlement slash cap can never draw a concurrent escrow's
    ///         reserved base. NOT a solvency value-equation summand — it
    ///         partitions existing staked ETH (spec §4 trap #3).
    mapping(uint64 listingIdx => uint128) public reservedStakeWei;

    /// @notice M22.4 (M-REP): O(1) per-publisher aggregate of currently-locked
    ///         stake — `Σ listing.stakedWei` over that publisher's listings.
    ///         Maintained at EVERY `stakedWei` mutation (create, topUp, delist,
    ///         sold-out refund, settlement slash, appeal-fallback zero), keyed by
    ///         `listing.publisher` (= wallet, sealed by `_resolveWallet` at
    ///         create). `getTrustValue` caps the displayed reputation term at
    ///         `min(R_n, this)`: a publisher cannot display reputation they no
    ///         longer back with slashable capital — kills the H1 farm-then-reclaim
    ///         (reclaim → aggregate drops → trust drops) and fixes H4's multi-copy
    ///         overstatement (a sold-out copy refunds its stake, uncovering its
    ///         rep). NOT a solvency value-equation summand — a derived aggregate,
    ///         asserted for consistency only (spec §4 trap #5).
    mapping(address publisher => uint256) public publisherLockedStakeWei;

    /// @notice Per-round appeal contributions. `ownTopUpWei` flows with the
    ///         appellant's stake (refunds with their side); `contingentTo-
    ///         OpponentWei` sits in the opposing side and refunds to the
    ///         appellant only if they are the final loser (game-theory.md
    ///         §"Appeals" contingent-contribution rule).
    struct RoundContribution {
        address appellant;
        uint128 ownTopUpWei;
        uint128 contingentToOpponentWei;
    }
    mapping(uint256 disputeId => mapping(uint8 round => RoundContribution))
        public appealContributions;

    /// @notice Registry resolving a burner EOA to the wallet that authorised it.
    ///         Consulted by `createListing` to scope the FHE ACL grant (and
    ///         the publisher identity) to the underlying wallet rather than
    ///         the calling `BurnerProxy`. See M4 in
    ///         `LISTING_FLOW_ROADMAP.md`.
    BurnerRegistry public burnerRegistry;

    /// @notice M26.0 (C1): canonical-proxy authenticator for `_resolveWallet`.
    ///         `_resolveWallet` reads the self-reported `burner()` off
    ///         `msg.sender`, so without this check ANY contract that returns a
    ///         victim's burner EOA could impersonate that wallet and drain its
    ///         listing stake (`delistListing`). The factory's
    ///         `predictProxyAddress(burnerEOA)` is the deterministic CREATE2
    ///         address the canonical `BurnerProxy` must live at; gating
    ///         `msg.sender` against it rejects any non-canonical caller. Wired
    ///         one-shot by `setBurnerProxyFactory` (OG-gated, mirroring
    ///         `setBurnerRegistry`), appended at the END of storage to preserve
    ///         the existing layout.
    BurnerProxyFactory public burnerProxyFactory;

    /// @notice M25.0: live ETH/USD price source — a Chainlink `AggregatorV3`
    ///         feed (8-decimal USD per ETH), read on every `createListing`
    ///         (create-time snapshot) and `buyListing` (live price). Replaces
    ///         the admin-set `ethPriceUsd8Dec` scalar + its `setEthPriceUsd`
    ///         setter (M16.1/M22.0), so the displayed price (the frontend reads
    ///         `currentEthPriceUsd8Dec()`) and the settlement price can no longer
    ///         drift apart, and there is no admin price path left to perturb it.
    ///         Chainlink ETH/USD is already 8-dec → maps 1:1 onto the old scalar
    ///         (no rescale). Settlement still reads the frozen per-listing
    ///         `snapshotCourtCostWei` / `snapshotDeterrenceWei`, never this live
    ///         feed, so in-flight dispute payouts are unaffected by a price move.
    ///         Immutable: wired once at deploy (Sepolia ETH/USD on testnet; a
    ///         `MockV3Aggregator` on localhost/hardhat — see `deploy/deploy.ts`).
    AggregatorV3Interface public immutable priceFeed;
    /// @notice M22.0 (M4): sane bounds for the ETH/USD price (8-decimal USD per
    ///         ETH) returned by `priceFeed`. The floor is non-zero — it both
    ///         rejects a zero/garbage feed answer and caps
    ///         `weiPerCent = 1e24 / price` so a wildly-wrong feed value cannot
    ///         blow up listing/dispute wei. Band: $100 … $1,000,000 per ETH.
    ///         A live ETH/USD read sits comfortably inside.
    uint256 private constant MIN_ETH_PRICE_USD_8_DEC = 100_00000000;
    uint256 private constant MAX_ETH_PRICE_USD_8_DEC = 1_000_000_00000000;
    /// @notice M25.0: max age (seconds) of a Chainlink round before
    ///         `_ethPriceUsd8Dec()` rejects it as stale. The Sepolia ETH/USD
    ///         feed has a 1h heartbeat; 6h gives headroom for an occasionally
    ///         missed testnet round while still rejecting a frozen/dead feed. A
    ///         mainnet deploy (deferred) should tighten this toward the feed's
    ///         heartbeat + a small buffer.
    uint256 private constant MAX_PRICE_STALENESS = 6 hours;
    // Wei-denominated base court cost per STAKE_REDESIGN_SPEC.md §3.3.1 and
    // game-theory.md §"Court tiers" (Small base). Pinned in wei so dispute
    // payouts do not drift with a future ETH/USD oracle.
    uint256 private constant BASE_COURT_COST_WEI = 0.0025 ether;

    /// @notice M16.1: deploy-configurable court windows + finality block-deltas
    ///         (production defaults: 24h dispute-raise window, 24h appeal
    ///         window, +4 safe-finality blocks, +64 hard-finality blocks). The
    ///         e2e stack deploys short windows so the full lifecycle runs in
    ///         real time on live Sepolia. Immutable: frozen at deploy, never
    ///         mutated (unlike the ETH price, which has a setter).
    uint64 public immutable disputeWindow;
    uint48 public immutable appealWindow;
    uint64 public immutable safeFinalityBlocks;
    uint64 public immutable hardFinalityBlocks;

    /// @param _disputeWindow      Seconds a buyer has to raise a dispute after
    ///                            purchase (threaded into `createEscrow`).
    /// @param _appealWindow       Seconds the appeal/retrial window stays open
    ///                            (threaded into `EscrowLib.resolveDispute`).
    /// @param _safeFinalityBlocks Block-delta for SafeFinality content release.
    /// @param _hardFinalityBlocks Block-delta for HardFinality content release.
    /// @param _priceFeed          M25.0: Chainlink ETH/USD `AggregatorV3` feed
    ///                            (8-decimal USD per ETH). Sepolia ETH/USD on
    ///                            testnet; a `MockV3Aggregator` on localhost.
    constructor(
        uint64 _disputeWindow,
        uint48 _appealWindow,
        uint64 _safeFinalityBlocks,
        uint64 _hardFinalityBlocks,
        address _priceFeed
    ) {
        linkedListings.initialize();
        publishers.push(
            Publisher({
                selfAddress: address(0),
                profileManifestId: bytes32(0),
                listingsIdxs: new uint64[](0)
            })
        );
        publishers.push(
            Publisher({
                selfAddress: msg.sender,
                profileManifestId: bytes32(0),
                listingsIdxs: new uint64[](0)
            })
        );
        publisherToIdx[msg.sender] = 1;

        disputeWindow = _disputeWindow;
        appealWindow = _appealWindow;
        safeFinalityBlocks = _safeFinalityBlocks;
        hardFinalityBlocks = _hardFinalityBlocks;
        // M25.0: wire the immutable ETH/USD feed. A zero wiring would brick every
        // buy/create at the first `latestRoundData()` read; reject it up front.
        // The answer itself is validated lazily on every read (`_ethPriceUsd8Dec`).
        if (_priceFeed == address(0)) revert InvalidPriceFeed();
        priceFeed = AggregatorV3Interface(_priceFeed);
    }

    error NotOg();
    error FeeBalanceIs0();
    error NotAPublisher();
    error AlreadyAPublisher();
    error BadNumberOfCopies(uint64 numCopies);
    error InsufficientFunds();
    error PaymentFailed();
    error SenderAlreadyBoughtIt();
    error ListingIsSoldOut();
    /// @notice M22.3 (M-COVER): `buyListing` slippage guard — the buyer's
    ///         `minCoverageWei` floor exceeds the currently-grantable coverage
    ///         (`min(freeStake, snapshotCourtCost + snapshotDeterrence)`).
    error CoverageBelowFloor();
    error SenderDidntBuyIt();
    error AlreadyReleased();
    error FinalityNotSatisfied();
    error CantFetchMoreListingsThan(uint16);
    /// @notice M21.1: reverted by `getBuyerEscrows` when the requested page
    ///         `count` is 0 or exceeds `MAX_BUYER_ESCROWS_IN_FETCH`.
    error CantFetchMoreEscrowsThan(uint16);
    error CallerNotArbitrator();
    error NotAParty();
    /// @notice Reverted when `createListing` cannot resolve a wallet for the
    ///         calling `BurnerProxy` — either no registry is wired up, the
    ///         caller is not a `BurnerProxy`, or its burner was never
    ///         registered. M4: the resolver is mandatory.
    error BurnerNotRegistered();
    /// @notice Reverted when the OG attempts to wire a zero address as the
    ///         burner registry.
    error InvalidBurnerRegistry();
    /// @notice Reverted when `setBurnerRegistry` is called after the registry
    ///         is already set. Pinning the registry pointer is the
    ///         non-upgradeable anchor that protects the FHE ACL recipient
    ///         from a compromised OG key.
    error RegistryAlreadySet();
    /// @notice M26.0 (C1): reverted by `setBurnerProxyFactory` once the factory
    ///         pointer is wired. One-shot for the same reason as
    ///         `RegistryAlreadySet` — the factory is the auth anchor for
    ///         `_resolveWallet`, so a hot swap would let a compromised OG key
    ///         re-point the canonical-proxy check.
    error FactoryAlreadySet();
    /// @notice M26.0 (C1): reverted by `setBurnerProxyFactory` on a zero
    ///         address — the factory is mandatory for the `_resolveWallet`
    ///         canonical-proxy gate.
    error InvalidBurnerProxyFactory();
    /// @notice M26.0 (C1): reverted by `_resolveWallet` when `msg.sender` is not
    ///         the canonical `BurnerProxy` for the burner it self-reports — i.e.
    ///         `msg.sender != burnerProxyFactory.predictProxyAddress(burner())`.
    ///         Closes the unauthenticated-impersonation hole (any contract could
    ///         otherwise return a victim's burner EOA and drain its stake).
    error NotCanonicalProxy();
    /// @notice M22.0 (M3): reverted when `setArbitrator` is called after the
    ///         arbitrator is already wired. `escrow.arbitrator` is snapshotted
    ///         at buy and `resolveDispute` checks against it, so swapping the
    ///         arbitrator once escrows exist would brick their resolution —
    ///         the pointer is one-shot, mirroring `RegistryAlreadySet`.
    error ArbitratorAlreadySet();
    /// @notice M22.0 (M3): reverted when `setArbitrator` is wired to the zero
    ///         address — the court is mandatory for any dispute path.
    error InvalidArbitrator();
    /// @notice M22.0 (M4): reverted by `_ethPriceUsd8Dec()` when the Chainlink
    ///         feed answer is outside `[MIN_ETH_PRICE_USD_8_DEC,
    ///         MAX_ETH_PRICE_USD_8_DEC]`. A zero (or absurd) price would brick
    ///         every buy/create via the `weiPerCent = 1e24 / price` divide.
    error EthPriceOutOfBounds();
    /// @notice M25.0: reverted by `_ethPriceUsd8Dec()` when the latest Chainlink
    ///         round is older than `MAX_PRICE_STALENESS` — the feed is frozen /
    ///         dead and the price cannot be trusted for a buy/create.
    error StalePriceFeed();
    /// @notice M25.0: reverted when the price feed is wired to the zero address
    ///         (constructor) or returns a non-positive answer / uninitialized
    ///         round (`_ethPriceUsd8Dec()`).
    error InvalidPriceFeed();
    /// @notice M25.0: reverted by `submitEvidence` when the escrow is not in a
    ///         live-dispute state (`InDispute` / `AwaitingRetrial` /
    ///         `AwaitingFinalization`). Evidence is meaningless before a dispute
    ///         exists or after it has settled (Kleros / ERC-1497 alignment).
    error DisputeNotLive();
    /// @notice Reverted when `createListing` is called with `manifestId` set
    ///         to `bytes32(0)`. The on-chain commitment to the off-chain
    ///         bundle is mandatory.
    error InvalidManifestId();
    /// @notice Reverted by `delistListing` when the resolved wallet behind
    ///         `msg.sender` does not match `listing.publisher`. Only the
    ///         original publisher's burner proxy can delist.
    error NotPublisher();
    /// @notice Reverted by `delistListing` when the listing still has at least
    ///         one in-flight escrow. Per spec §3.2 a buyer mid-purchase must
    ///         not have the seller's stake yanked out from under them.
    error HasLiveEscrows();
    /// @notice Reverted by `appeal` when the calling wallet is not the loser
    ///         of the prior majority verdict. Only the losing party can
    ///         extend a majority verdict by appealing (game-theory.md
    ///         §"Appeals").
    error OnlyLosingPartyMayAppeal();
    /// @notice Reverted by `appeal` when the buyer-only tie path is invoked
    ///         by a wallet that is not the buyer (publisher cannot tie-
    ///         appeal — game-theory.md §"Appeals" buyer-only tie rule).
    error OnlyBuyerCanAppealTie();
    /// @notice Reverted by `raiseDispute` when `evidenceURI` is empty. A
    ///         dispute must carry a stated claim (ERC-1497 evidence URI) so the
    ///         court and the publisher have something concrete to rule on /
    ///         rebut. Evidence stays emit-only (no on-chain storage); the
    ///         in-app read is the bounded `Evidence`-log scan (M23.9).
    error EmptyEvidence();
    /// @notice Reverted by `appeal` when `msg.value` does not equal the
    ///         round-specific stake returned by `appealCost`.
    error InvalidAppealStake();
    /// @notice Reverted by `appeal` when the 24h appeal window has closed.
    error AppealWindowClosed();
    /// @notice Reverted by `appeal` when the escrow is not in a state that
    ///         accepts appeals (`AwaitingRetrial` for tie, `AwaitingFinaliz-
    ///         ation` for majority).
    error NotInAppealableState();
    /// @notice Reverted by `finalizeIfAppealWindowClosed` /
    ///         `executeAppealFallback` when the 24h appeal window has not
    ///         expired yet.
    error AppealWindowStillOpen();
    /// @notice Reverted by `executeAppealFallback` when the dispute did not
    ///         reach the 2-round no-majority precondition.
    error NotAtFallbackTrigger();

    modifier isOg() {
        if (publisherToIdx[msg.sender] != 1) revert NotOg();
        _;
    }

    /// @notice Wire the `JurorCourt` arbitrator. OG-gated and ONE-SHOT (M22.0
    ///         / M3) — `escrow.arbitrator` is snapshotted at buy time and
    ///         `resolveDispute` checks against it, so swapping the arbitrator
    ///         after escrows exist would brick their resolution. Mirrors the
    ///         `setBurnerRegistry` guard pair (`ArbitratorAlreadySet` once set,
    ///         `InvalidArbitrator` on a zero address).
    /// @param  _arbitrator The deployed `JurorCourt`.
    function setArbitrator(address _arbitrator) external isOg {
        if (address(arbitratorContract) != address(0)) revert ArbitratorAlreadySet();
        if (_arbitrator == address(0)) revert InvalidArbitrator();
        arbitratorContract = IArbitrator(_arbitrator);
    }

    /// @notice M25.0: read the live ETH/USD price (8-decimal USD per ETH) from
    ///         the Chainlink feed, reverting on a non-positive answer / unset
    ///         round (`InvalidPriceFeed`), a stale round (`StalePriceFeed`,
    ///         > `MAX_PRICE_STALENESS`), or a value outside the sane
    ///         `[MIN, MAX]` band (`EthPriceOutOfBounds`). `createListing`
    ///         snapshots it at create time; `buyListing` recomputes the live
    ///         purchase price from it. Dispute payouts read the per-listing
    ///         snapshot, never this — so a price move cannot perturb an
    ///         in-flight settlement.
    function _ethPriceUsd8Dec() internal view returns (uint256) {
        (, int256 answer, , uint256 updatedAt, ) = priceFeed.latestRoundData();
        if (answer <= 0 || updatedAt == 0) revert InvalidPriceFeed();
        if (block.timestamp - updatedAt > MAX_PRICE_STALENESS) revert StalePriceFeed();
        uint256 price = uint256(answer);
        _requireSaneEthPrice(price);
        return price;
    }

    /// @notice M25.0: the live Chainlink ETH/USD price (8-decimal USD per ETH)
    ///         the contract will charge on `buyListing` and snapshot on
    ///         `createListing`. The frontend reads THIS getter (was the
    ///         `ethPriceUsd8Dec` storage getter) so the displayed price equals
    ///         the settlement price — no static / admin-set drift. Reverts on a
    ///         stale / out-of-band / invalid feed (see `_ethPriceUsd8Dec`).
    function currentEthPriceUsd8Dec() external view returns (uint256) {
        return _ethPriceUsd8Dec();
    }

    /// @notice M22.0 (M4): revert unless `priceUsd8Dec` is within the sane
    ///         `[MIN_ETH_PRICE_USD_8_DEC, MAX_ETH_PRICE_USD_8_DEC]` band. The
    ///         non-zero floor guards `weiPerCent = 1e24 / price` against a
    ///         div-by-zero brick (and against a wildly-wrong feed value
    ///         exploding the wei conversion).
    function _requireSaneEthPrice(uint256 priceUsd8Dec) internal pure {
        if (priceUsd8Dec < MIN_ETH_PRICE_USD_8_DEC || priceUsd8Dec > MAX_ETH_PRICE_USD_8_DEC)
            revert EthPriceOutOfBounds();
    }

    /// @notice Wire the `BurnerRegistry` consulted by `createListing` to
    ///         resolve the wallet behind a calling `BurnerProxy`. OG-gated
    ///         and ONE-SHOT — subsequent calls revert with
    ///         `RegistryAlreadySet`. The registry pointer is the
    ///         non-upgradeable anchor for the FHE ACL recipient; allowing a
    ///         hot swap would let a compromised OG key redirect every future
    ///         publisher's listing ACL to an attacker-controlled wallet.
    /// @param  _registry The deployed `BurnerRegistry` singleton.
    function setBurnerRegistry(address _registry) external isOg {
        if (address(burnerRegistry) != address(0)) revert RegistryAlreadySet();
        if (_registry == address(0)) revert InvalidBurnerRegistry();
        burnerRegistry = BurnerRegistry(_registry);
    }

    /// @notice M26.0 (C1): wire the `BurnerProxyFactory` that `_resolveWallet`
    ///         uses to authenticate the calling proxy as canonical. OG-gated
    ///         and ONE-SHOT — subsequent calls revert `FactoryAlreadySet`,
    ///         mirroring `setBurnerRegistry`. The factory address is part of
    ///         every proxy's CREATE2 prediction, so it is the non-upgradeable
    ///         auth anchor; a hot swap would let a compromised OG key re-point
    ///         the canonical-proxy gate.
    /// @param  _factory The deployed `BurnerProxyFactory` singleton.
    function setBurnerProxyFactory(address _factory) external isOg {
        if (address(burnerProxyFactory) != address(0)) revert FactoryAlreadySet();
        if (_factory == address(0)) revert InvalidBurnerProxyFactory();
        burnerProxyFactory = BurnerProxyFactory(_factory);
    }

    function ogWithdraw() public isOg nonReentrant {
        if (escrowState.feeStoreBalanceWei == 0) revert FeeBalanceIs0();
        uint256 amount = escrowState.feeStoreBalanceWei;
        escrowState.feeStoreBalanceWei = 0;
        // arbitrary-send-eth FP: pull-to-self (isOg, nonReentrant, CEI).
        // slither-disable-next-line arbitrary-send-eth
        (bool refunded, ) = msg.sender.call{value: amount}("");
        if (!refunded) revert PaymentFailed();
    }

    function getSelfPublisherProfile()
        public
        view
        returns (address selfAddress, uint256 totalListings)
    {
        uint64 idx = publisherToIdx[msg.sender];
        if (idx == 0) revert NotAPublisher();

        Publisher storage pub = publishers[idx];
        return (pub.selfAddress, pub.listingsIdxs.length);
    }

    function getSelfPublisherListingAtIndex(uint256 arrayIndex) public view returns (uint64) {
        uint64 idx = publisherToIdx[msg.sender];
        if (idx == 0) revert NotAPublisher();

        return publishers[idx].listingsIdxs[arrayIndex];
    }

    /// @notice Point the caller's publisher record at an off-chain profile
    ///         manifest (Arweave/ANS-104 id). Keyed by `msg.sender` — consistent
    ///         with `getSelfPublisherProfile` — and deliberately NOT
    ///         burner-proxy-routed: the profile is public, so it needs no
    ///         BurnerProxy in its path (unlike `createListing` / `castVote`).
    /// @param manifestId the profile manifest pointer (bytes32(0) clears it).
    function setProfileManifest(bytes32 manifestId) external {
        uint64 idx = publisherToIdx[msg.sender];
        if (idx == 0) revert NotAPublisher();

        publishers[idx].profileManifestId = manifestId;
        emit PublisherProfileUpdated(msg.sender, manifestId);
    }

    /// @notice Address-keyed read backing the public `/user/:address` profile
    ///         page (M23.10): returns the profile pointer plus the full listing
    ///         gallery in one call.
    /// @param publisher the publisher address to look up.
    function getPublisherProfile(
        address publisher
    )
        external
        view
        returns (address selfAddress, bytes32 profileManifestId, uint64[] memory listingsIdxs)
    {
        uint64 idx = publisherToIdx[publisher];
        if (idx == 0) revert NotAPublisher();

        Publisher storage pub = publishers[idx];
        return (pub.selfAddress, pub.profileManifestId, pub.listingsIdxs);
    }

    function addSelfPublisher() public {
        if (publisherToIdx[msg.sender] != 0) revert AlreadyAPublisher();

        uint64 idx = uint64(publishers.length);
        publishers.push(
            Publisher({
                selfAddress: msg.sender,
                profileManifestId: bytes32(0),
                listingsIdxs: new uint64[](0)
            })
        );
        publisherToIdx[msg.sender] = idx;
    }

    /// M23.1: emitted when a publisher repoints their off-chain profile manifest.
    event PublisherProfileUpdated(address indexed publisher, bytes32 manifestId);

    event ListingPosted(
        address indexed publisher,
        uint64 indexed listingIdx,
        ReleaseStrategy indexed releaseStrategy,
        uint64 priceCentsUSD,
        NumCopiesCategory copies,
        uint64 numCopies,
        uint64 blockTimestampWhenPosted
    );

    // B0 buyer-event groundwork (indexer-friendly events). All additive — no
    // external function ABI changes. Fields the frontend filters on are
    // indexed. See milestone-feedback/B0.md.

    /// @notice Emitted on every purchase. `buyer` is indexed so B2 can
    ///         enumerate a wallet's purchases; `escrowId` lets the buyer track
    ///         the resulting escrow without brute-scanning every escrow.
    event CopyPurchased(address indexed buyer, uint64 indexed listingIdx, uint256 escrowId);
    /// @notice Emitted when a listing's last copy sells (status → Sold).
    event ListingSold(uint64 indexed listingIdx);
    /// @notice Emitted when a publisher delists an Active listing.
    event ListingDelisted(uint64 indexed listingIdx);

    /// @notice Per-listing stake lifecycle (STAKE_REDESIGN_SPEC.md §3). The
    ///         pre-redesign StakeDeposited / Withdrawn / Locked / Unlocked
    ///         event ideas are obsolete once the publisher-wide pool is removed
    ///         in SR1.
    event StakedAtCreate(uint64 indexed listingIdx, address indexed publisher, uint256 stakedWei);
    event StakeToppedUp(uint64 indexed listingIdx, address indexed by, uint256 amount);
    event StakeRefundedOnDelist(
        uint64 indexed listingIdx,
        address indexed publisher,
        uint256 refundedWei
    );
    event StakeRefundedOnSoldOut(
        uint64 indexed listingIdx,
        address indexed publisher,
        uint256 refundedWei
    );
    /// @notice Buyer-wins settlement: publisher stake slashed to jurors +
    ///         platform (NEVER to the buyer — the wallet-only-payout invariant
    ///         forbids party-to-party transfers). `escrowId` is the indexer
    ///         join key; the winning buyer is recoverable via CopyPurchased /
    ///         EscrowResolved. `slashedWei` can be 0 when an under-staked
    ///         publisher's stake was already exhausted.
    event StakeSlashed(uint64 indexed listingIdx, uint256 indexed escrowId, uint256 slashedWei);
    /// @notice Seller-wins settlement: the buyer's dispute fee slashed to
    ///         jurors + platform (symmetric to StakeSlashed).
    event BuyerFeeSlashed(uint64 indexed listingIdx, uint256 indexed escrowId, uint256 slashedWei);

    /// @notice A no-majority verdict landed the escrow in AwaitingRetrial,
    ///         opening the 24h retrial / tie-appeal window.
    event RetrialTriggered(uint256 indexed escrowId, uint256 indexed disputeId);
    /// @notice The buyer abandoned the dispute and the escrow was force-
    ///         finalized (seller-wins default). Replaces the old
    ///         `Ruling(_, 0, 1)` overload that collided with disputeID 0.
    event DefaultFinalized(uint256 indexed escrowId);
    /// @notice Two-round no-majority fallback: the listing price was split
    ///         50/50, every court stake refunded, nothing routed to platform.
    event FallbackSettled(uint256 indexed escrowId, uint256 indexed disputeId);

    uint32 private constant MAX_N_COPIES = 1e9;

    function createListing(
        bytes32 title,
        uint64 priceCentsUSD,
        NumCopiesCategory copies,
        ReleaseStrategy releaseStrategy,
        uint64 numCopies,
        externalEuint128 inputKeyCt,
        bytes calldata inputProof,
        bytes12 iv,
        bytes32 manifestId,
        string calldata metaEvidenceURI
    ) external payable nonReentrant {
        if (copies == NumCopiesCategory.N && (numCopies == 0 || numCopies > MAX_N_COPIES)) {
            revert BadNumberOfCopies(numCopies);
        }
        // Phase 1 (security remediation #3): the on-chain commitment to the
        // off-chain bundle is mandatory. Empty / 404 / bait-and-switch
        // listings are now impossible — the bundle ID is sealed at commit
        // time and verified at recovery time.
        if (manifestId == bytes32(0)) revert InvalidManifestId();

        // M4: resolve the underlying wallet behind the calling `BurnerProxy`.
        // This is the identity that owns the listing on-chain (stake,
        // publisher record, FHE ACL recipient) — never `msg.sender`, which
        // is the proxy contract itself.
        address wallet = _resolveWallet();

        // Freeze dispute-cost split into the listing at create time per
        // STAKE_REDESIGN_SPEC.md §3.3.2. BASE_COURT_COST_WEI is wei-flat;
        // the percentage components remain price-proportional. M25.0: reads the
        // live Chainlink ETH/USD price and snapshots the result, so a later
        // price move only affects listings created after it.
        uint256 weiPerCent = 1e24 / _ethPriceUsd8Dec();
        // M22.8 (L2): SafeCast the dispute-cost snapshots. Bounded by
        // construction (priceCentsUSD fits the listing's USD-cent field), so
        // this is defense-in-depth — a SafeCast revert beats a silent truncation.
        uint128 courtCostWei = (BASE_COURT_COST_WEI +
            ((uint256(priceCentsUSD) * 3) / 100) * weiPerCent).toUint128();
        uint128 deterrenceWei = (((uint256(priceCentsUSD) * 10) / 100) * weiPerCent).toUint128();

        euint128 keyCt = FHE.fromExternal(inputKeyCt, inputProof);
        FHE.allowThis(keyCt);
        // M4: grant the resolved wallet ACL on the encrypted key so it can be
        // recovered via Zama's `userDecrypt` on any device the wallet signs
        // from (cross-device recovery — see roadmap M15).
        FHE.allow(keyCt, wallet);

        if (publisherToIdx[wallet] == 0) {
            // Inline the publisher record (cannot call `addSelfPublisher`
            // here — that helper uses `msg.sender`, which is the proxy).
            uint64 pIdx = uint64(publishers.length);
            publishers.push(
                Publisher({
                    selfAddress: wallet,
                    profileManifestId: bytes32(0),
                    listingsIdxs: new uint64[](0)
                })
            );
            publisherToIdx[wallet] = pIdx;
        }

        numCopies =
            copies == NumCopiesCategory.Infinite
                ? 0
                : copies == NumCopiesCategory.One
                    ? 1
                    : numCopies;

        uint64 blockTimestampWhenPosted = uint64(block.timestamp);
        uint64 listingIdx = uint64(listings.length);

        // M22.0 (L2): narrow the staked `msg.value` once via SafeCast (reverts
        // on > uint128 max instead of truncating), reused by the struct + emit.
        uint128 stakedAtCreate = msg.value.toUint128();

        listings.push(
            Listing({
                title: title,
                publisher: wallet,
                keyCt: keyCt,
                copies: copies,
                numCopies: numCopies,
                releaseStrategy: releaseStrategy,
                priceCentsUSD: priceCentsUSD,
                status: ListingStatus.Active,
                exists: true,
                blockTimestampWhenPosted: blockTimestampWhenPosted,
                iv: iv,
                liveEscrowCount: 0,
                manifestId: manifestId,
                stakedWei: stakedAtCreate,
                snapshotCourtCostWei: courtCostWei,
                snapshotDeterrenceWei: deterrenceWei
            })
        );

        // M22.4 (M-REP): keep the O(1) locked-stake aggregate in sync.
        publisherLockedStakeWei[wallet] += uint256(stakedAtCreate);

        uint64 pubIdx = publisherToIdx[wallet];
        publishers[pubIdx].listingsIdxs.push(listingIdx);
        // SR3 (STAKE_REDESIGN_SPEC.md §3.4): under-funded listings land in a
        // dedicated sentinel so buyers paginating the default feed
        // (`getListings(0, …)`) never see them. The contract surface is
        // exposed but v1 frontend does not render the spam tier.
        if (uint256(msg.value) >= uint256(courtCostWei) + uint256(deterrenceWei)) {
            linkedListings.appendToUnsold(listingIdx);
        } else {
            linkedListings.appendToUnderStaked(listingIdx);
        }

        emit ListingPosted(
            wallet,
            listingIdx,
            releaseStrategy,
            priceCentsUSD,
            copies,
            numCopies,
            blockTimestampWhenPosted
        );
        emit MetaEvidence(listingIdx, metaEvidenceURI);
        emit StakedAtCreate(listingIdx, wallet, stakedAtCreate);
    }

    /// @notice Resolve the wallet that owns the burner controlling
    ///         `msg.sender` (a `BurnerProxy`). Reverts with
    ///         `BurnerNotRegistered` if the registry is unset, the caller is
    ///         not a proxy, or its burner has no recorded owner.
    /// @return wallet The wallet authorised at registry time.
    function _resolveWallet() internal view returns (address wallet) {
        BurnerRegistry registry = burnerRegistry;
        if (address(registry) == address(0)) revert BurnerNotRegistered();
        // `BurnerProxy(msg.sender).burner()` reverts if `msg.sender` is an
        // EOA (no code) or a non-proxy contract — both cases bubble up here
        // and the publisher cannot proceed without a properly set-up burner
        // stack.
        address burnerEOA = BurnerProxy(payable(msg.sender)).burner();
        // M26.0 (C1): authenticate the caller as the CANONICAL proxy for the
        // burner it self-reports. Without this, any contract returning a
        // victim's burner EOA impersonates that wallet and drains its stake.
        if (msg.sender != burnerProxyFactory.predictProxyAddress(burnerEOA))
            revert NotCanonicalProxy();
        wallet = registry.burnerOwner(burnerEOA);
        if (wallet == address(0)) revert BurnerNotRegistered();
    }

    /// @notice Add `msg.value` to the per-listing stake on an Active listing.
    ///         Callable by anyone — a top-up only raises the buyer-visible
    ///         guarantee (spec §3.2). Active-only per spec §7 Q1 (top-up on
    ///         Sold listings would muddle the sold-out refund accounting in
    ///         `_unlockStake`). SR3: a top-up that pushes an under-staked
    ///         listing past `snapshotCourtCostWei + snapshotDeterrenceWei`
    ///         promotes the node from sentinel 3 to sentinel 0.
    function topUpStake(uint64 listingIdx) external payable {
        Listing storage listing = listings[listingIdx];
        if (listing.status != ListingStatus.Active) revert ListingIsSoldOut();
        uint128 stakeBefore = listing.stakedWei;
        uint128 stakeAfter = stakeBefore + msg.value.toUint128(); // M22.0 (L2)
        listing.stakedWei = stakeAfter;
        // M22.4 (M-REP): aggregate tracks the stake delta (== msg.value).
        publisherLockedStakeWei[listing.publisher] += uint256(stakeAfter - stakeBefore);

        uint256 threshold =
            uint256(listing.snapshotCourtCostWei) + uint256(listing.snapshotDeterrenceWei);
        if (uint256(stakeBefore) < threshold && uint256(stakeAfter) >= threshold) {
            linkedListings.moveToFullyStaked(listingIdx);
        }

        emit StakeToppedUp(listingIdx, msg.sender, msg.value);
    }

    /// @notice Delist an Active listing owned by the caller's resolved wallet.
    ///         Reverts when `liveEscrowCount > 0` so buyers mid-purchase keep
    ///         their guarantee. Refunds `stakedWei` directly to `msg.sender`
    ///         via a low-level `.call` so the bundled
    ///         `BurnerProxy.executeBatch([delistListing, createListing])` flow
    ///         can fund the new listing from the proxy's intermediate balance
    ///         (spec §3.2.1 — the single wallet-only-payout-invariant
    ///         exception alongside the buyer-wins/sold-out paths that use
    ///         pendingWithdrawals).
    function delistListing(uint64 listingIdx) external nonReentrant {
        Listing storage listing = listings[listingIdx];
        address wallet = _resolveWallet();
        if (wallet != listing.publisher) revert NotPublisher();
        if (listing.liveEscrowCount > 0) revert HasLiveEscrows();

        uint128 stake = listing.stakedWei;
        listing.stakedWei = 0;
        // M22.4 (M-REP): publisher reclaimed the stake — drop it from the
        // aggregate so the reputation cap can no longer count it (H1).
        publisherLockedStakeWei[listing.publisher] -= uint256(stake);
        listing.status = ListingStatus.Delisted;
        linkedListings.moveToDelisted(listingIdx);
        emit ListingDelisted(listingIdx);

        if (stake > 0) {
            // arbitrary-send-eth FP: pull-to-self (nonReentrant, CEI).
            // slither-disable-next-line arbitrary-send-eth
            (bool refunded, ) = msg.sender.call{value: stake}("");
            if (!refunded) revert PaymentFailed();
            emit StakeRefundedOnDelist(listingIdx, listing.publisher, stake);
        }
    }

    /// @param minCoverageWei M22.3 (M-COVER) buyer's demanded coverage floor —
    ///        the seller-side capital a winning buyer is guaranteed to be able
    ///        to draw on a dispute (`courtCost + deterrence` slash-worth). The
    ///        reserve-or-revert guard below grants exactly this much, keyed on
    ///        the listing (not the buyer), so it holds on the proxy-buy path
    ///        (`escrow.buyer == proxy`). Pass `0` to opt into shared coverage
    ///        (no reservation; builds zero reputation, spec §2.1/§2.2).
    function buyListing(uint64 listingIdx, uint128 minCoverageWei) external payable nonReentrant {
        if (buyerToBlockNumberAtSale[listingIdx][msg.sender] != 0) revert SenderAlreadyBoughtIt();

        Listing memory listing = listings[listingIdx];
        if (listing.status != ListingStatus.Active) revert ListingIsSoldOut();

        // M25.0: live Chainlink ETH/USD price. The buyer pays at the current
        // price; the listing's frozen snapshot governs any later dispute.
        uint256 weiPerCent = 1e24 / _ethPriceUsd8Dec();
        uint256 costWei = uint256(listing.priceCentsUSD) * weiPerCent;

        if (msg.value < costWei) revert InsufficientFunds();

        // M22.3 (M-COVER): reserve-or-revert slippage guard. The buyer's floor
        // must be backed by currently-free base stake AND within the per-escrow
        // slash-worth ceiling (snapshotCourtCost + snapshotDeterrence) — so the
        // coverage the buyer saw off-chain is the coverage they get atomically,
        // immune to a concurrent dispute draining the shared base first (the
        // TOCTOU dilution this milestone closes). `freeStake` excludes the
        // coverage already reserved to live escrows; the `min(…, ceiling)`
        // inherently caps the demandable floor at one dispute's slash-worth,
        // which keeps `reservedStakeWei ≤ stakedWei` after the reservation
        // below. Reservation is keyed on `listingIdx`, so the guard holds
        // regardless of caller (incl. proxy-buy, `escrow.buyer == proxy`).
        uint256 coverageCeiling =
            uint256(listing.snapshotCourtCostWei) + uint256(listing.snapshotDeterrenceWei);
        uint256 freeStake = uint256(listing.stakedWei) - uint256(reservedStakeWei[listingIdx]);
        uint256 grantable = freeStake < coverageCeiling ? freeStake : coverageCeiling;
        if (grantable < uint256(minCoverageWei)) revert CoverageBelowFloor();

        buyerToBlockNumberAtSale[listingIdx][msg.sender] = uint64(block.number);

        if (listing.copies == NumCopiesCategory.One) {
            listing.numCopies = 0;
            listing.status = ListingStatus.Sold;
            linkedListings.moveToSold(listingIdx);
        } else if (listing.copies == NumCopiesCategory.N) {
            if (--listing.numCopies == 0) {
                listing.status = ListingStatus.Sold;
                linkedListings.moveToSold(listingIdx);
            }
        } else {
            ++listing.numCopies;
        }

        listing.liveEscrowCount += 1;
        listings[listingIdx] = listing;
        if (listing.status == ListingStatus.Sold) {
            emit ListingSold(listingIdx);
        }

        if (listing.releaseStrategy == ReleaseStrategy.SoftFinality) {
            FHE.allow(listing.keyCt, msg.sender);
            listingReleasedTo[listingIdx][msg.sender] = true;
        }

        // M22.3 (M-COVER): commit the granted coverage. `g == minCoverageWei`
        // (the guard above proved it ≤ free base stake and ≤ one slash-worth),
        // so `reservedStakeWei ≤ stakedWei` holds. The same value is snapshotted
        // onto the escrow (`reservedCoverageWei`) for the settlement slash cap
        // and the M6 reputation credit; `_unlockStake` releases it on settle.
        reservedStakeWei[listingIdx] += minCoverageWei;

        // SR1: F_L_i = 0. The full price routes to escrow; platform revenue
        // is sourced solely from dispute deterrence. M16.1: the dispute-raise
        // window is deploy-configurable (production default 24h, game-theory.md
        // §"Court" opening paragraph). `createEscrow` stores it in the uint48
        // `disputeDeadline`, so narrow the uint64 here.
        uint256 escrowId = escrowState.createEscrow(
            msg.sender,
            listing.publisher,
            address(arbitratorContract),
            listingIdx,
            costWei.toUint96(), // M22.0 (L2): revert on > uint96 max
            uint48(disputeWindow),
            minCoverageWei // M-COVER: escrow.reservedCoverageWei = granted floor
        );
        // M21.1: index the escrow for the per-buyer "my purchases" read and the
        // (listing, buyer) -> escrowId reload-restore read. M24.6 (S2a) adds the
        // per-listing index for the deterministic publisher dispute surface.
        // Three O(1) SSTORE-pushes (the per-listing array push rides the
        // accepted fresh redeploy).
        buyerEscrows[msg.sender].push(escrowId);
        buyerListingEscrowIdPlusOne[listingIdx][msg.sender] = escrowId + 1;
        listingEscrows[listingIdx].push(escrowId);
        emit CopyPurchased(msg.sender, listingIdx, escrowId);

        uint256 excess = msg.value - costWei;
        if (excess > 0) {
            (bool refunded, ) = msg.sender.call{value: excess}("");
            if (!refunded) revert PaymentFailed();
        }
    }

    // M22.0 (L1): `nonReentrant` — the trailing excess-refund `.call` is the
    // only external value-mover here, and every other value-moving entrypoint
    // already carries the guard. No nesting risk: the internal calls are a
    // library write, a cross-contract `createDispute`/`FHE.allow`, and an EOA
    // refund — none re-enter a `nonReentrant` function on this gate.
    function raiseDispute(
        uint256 escrowId,
        JurorCourt.CourtTier tier,
        string calldata evidenceURI
    ) external payable nonReentrant {
        // M23.2: a dispute must carry a stated claim. Checked first (before any
        // state read/effect) and additive, so every downstream revert
        // (`InsufficientFunds`, `OnlyBuyer`, …) still fires exactly as before
        // for a non-empty arg. Evidence is emit-only per ERC-1497 — no storage.
        require(bytes(evidenceURI).length > 0, EmptyEvidence());

        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        Listing storage listing = listings[escrow.itemIdx];

        // SR1: buyer pays exactly what the publisher staked at create time.
        // game-theory.md §"Court tiers" v1: the buyer picks the tier; v1
        // only accepts `Small` (JurorCourt.arbitrationCost reverts
        // UnsupportedTierInV1 on Medium/Large). The snapshot already covers
        // the publisher's chosen tier at create time — v2 revisits when
        // cross-tier-at-raise needs a price delta.
        uint256 totalCost =
            uint256(listing.snapshotCourtCostWei) + uint256(listing.snapshotDeterrenceWei);

        if (msg.value < totalCost) revert InsufficientFunds();

        // SR4: extraData carries `(courtCostWei, tier)`; both
        // `arbitrationCost` and `createDispute` on JurorCourt reject
        // non-Small tiers, so v1 fails fast at the createDispute call below.
        bytes memory extraData = abi.encode(uint256(listing.snapshotCourtCostWei), tier);

        // M22.0 (L2): SafeCast for defense-in-depth. This site is in practice
        // unreachable — `totalCost = base + 0.13·costWei < costWei`, so the
        // `costWei.toUint96()` guard in `buyListing` already reverts for any
        // price large enough to overflow uint96 here; you cannot own an escrow
        // on such a listing. Guarded anyway so the invariant is local.
        escrowState.raiseDispute(escrowId, msg.sender, totalCost.toUint96());

        // SR5: seed the court-stake bookkeeping with the snapshot. Both
        // sides start at `snapshotCourtCostWei` (publisher's portion came
        // from `listing.stakedWei` at create time; buyer's portion from the
        // `msg.value` above). M22.3 (M6): no raise-time `capAtRaiseWei`
        // snapshot any more — reputation deltas in `settleAtRuling` /
        // `forceFinalize` read the buy-time `escrow.reservedCoverageWei`, which
        // already survives any post-raise `topUpStake` or appeal-driven growth
        // of `listing.stakedWei`.
        publisherCourtStakeWei[escrowId] = listing.snapshotCourtCostWei;
        buyerCourtStakeWei[escrowId] = listing.snapshotCourtCostWei;

        uint256 disputeID = arbitratorContract.createDispute(2, extraData);
        disputeToEscrow[disputeID] = escrowId;
        escrowDispute[escrowId] = disputeID + 1;

        // M16.1: grant the v1 fast-lane juror set {admin, ai1, ai2} FHE ACL on
        // the disputed listing's content key so each juror can `userDecrypt`
        // it (exactly like a buyer does) and judge the dispute against the
        // actual content. The gate kept persistent access via `allowThis` at
        // create time, so it can re-grant here in this later tx. The grant is
        // one-shot yet covers every appeal round because the v1 juror set is
        // fixed. NOTE: FHE ACL grants are permanent / non-revocable, so these
        // jurors retain content access after the dispute resolves — acceptable
        // for the trusted v1 set. Per-round re-grants for *drafted* jurors and
        // the retained-access trust implication are M19+ (token-pool) work.
        IJurorCourt court = IJurorCourt(address(arbitratorContract));
        FHE.allow(listing.keyCt, court.admin());
        FHE.allow(listing.keyCt, court.ai1());
        FHE.allow(listing.keyCt, court.ai2());

        emit Dispute(arbitratorContract, disputeID, escrow.itemIdx, escrowId);

        // M23.2: ERC-1497 evidence emitted atomically with the dispute. The
        // indexed `_evidenceGroupID` is `escrowId` — matching the `Dispute`
        // event's group id and the bounded-reads key (M23.9). Mirrors
        // `submitEvidence`'s emit; not stored on chain (gas).
        emit Evidence(arbitratorContract, escrowId, msg.sender, evidenceURI);

        uint256 excess = msg.value - totalCost;
        if (excess > 0) {
            (bool refunded, ) = msg.sender.call{value: excess}("");
            if (!refunded) revert PaymentFailed();
        }
    }

    function submitEvidence(uint256 escrowId, string calldata evidenceURI) external {
        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        if (msg.sender != escrow.buyer && msg.sender != escrow.seller) {
            revert NotAParty();
        }
        // M25.0 (Kleros / ERC-1497 alignment): evidence is only meaningful while
        // a dispute is live. Reject emits before a dispute exists or after it has
        // settled; submission stays open / non-turn-based within the window (both
        // parties, any round — InDispute, the AwaitingRetrial tie window, and the
        // AwaitingFinalization majority-appeal window all still accept evidence).
        EscrowLib.Status st = escrow.status;
        if (
            st != EscrowLib.Status.InDispute &&
            st != EscrowLib.Status.AwaitingRetrial &&
            st != EscrowLib.Status.AwaitingFinalization
        ) revert DisputeNotLive();
        emit Evidence(arbitratorContract, escrowId, msg.sender, evidenceURI);
    }

    function approveDelivery(uint256 escrowId, uint8 rating) external {
        // M22.3 (M6): the success reputation credit is read by EscrowLib from
        // the buy-time `escrow.reservedCoverageWei` snapshot — no live cap arg.
        escrowState.approveDelivery(escrowId, msg.sender, rating);
        _unlockStake(escrowId);
    }

    function claimPassedDeadline(uint256 escrowId) external {
        escrowState.claimPassedDeadline(escrowId);
        _unlockStake(escrowId);
    }

    /// @notice Settle the per-listing escrow counter. On the last in-flight
    ///         escrow of a Sold listing, refunds whatever survived `rule`'s
    ///         buyer-wins slash to the publisher's pendingWithdrawals (the
    ///         sold-out refund path per spec §3.1.6).
    function _unlockStake(uint256 escrowId) internal {
        EscrowLib.Escrow storage escrow = escrowState.escrows[escrowId];
        Listing storage listing = listings[escrow.itemIdx];

        // M22.3 (M-COVER): single reservation-release site. Every terminator
        // routes through `_unlockStake` exactly once — `approveDelivery`,
        // `claimPassedDeadline`, `finalizeIfAppealWindowClosed`,
        // `triggerDefaultFinalization`, and `executeAppealFallback` (BOTH the
        // round-1 (H3/M22.2b) and round-2 fallback paths) — so freeing the
        // per-escrow coverage here covers all of them for free. The escrow is
        // still live (this is its terminalizing tx), so `reservedStakeWei`
        // includes this escrow's `reservedCoverageWei`; the subtraction cannot
        // underflow. floor-0 escrows subtract 0. On the last escrow of a Sold
        // listing this drops `reservedStakeWei` to 0 just before the sold-out
        // branch zeroes `stakedWei`, so the `stakedWei ≥ reservedStakeWei`
        // closure holds (both → 0).
        reservedStakeWei[escrow.itemIdx] -= escrow.reservedCoverageWei;

        if (listing.liveEscrowCount > 0) {
            listing.liveEscrowCount -= 1;
        }

        if (
            listing.status == ListingStatus.Sold &&
            listing.liveEscrowCount == 0 &&
            listing.stakedWei > 0
        ) {
            uint128 refunded = listing.stakedWei;
            escrowState.pendingWithdrawals[listing.publisher] += refunded;
            listing.stakedWei = 0;
            // M22.4 (M-REP): sold-out residual refunded — drop it from the
            // aggregate (the H1 full-refund site: rep it earned is now uncovered).
            publisherLockedStakeWei[listing.publisher] -= uint256(refunded);
            emit StakeRefundedOnSoldOut(escrow.itemIdx, listing.publisher, refunded);
        }
    }

    /// @notice ERC-792 ruling callback. SR5 defers settlement: the escrow
    ///         lands in a holding status (`AwaitingRetrial` on no-majority,
    ///         `AwaitingFinalization` on majority) with a 24h appeal window.
    ///         Funds and reputation flips happen in
    ///         `finalizeIfAppealWindowClosed`, `triggerDefaultFinalization`,
    ///         or `executeAppealFallback` once the window closes.
    function rule(uint256 _disputeID, uint256 _ruling) external override {
        if (msg.sender != address(arbitratorContract)) revert CallerNotArbitrator();
        uint256 escrowId = disputeToEscrow[_disputeID];

        // M16.1: thread the deploy-configured appeal window (a library can't
        // hold immutables) into the holding-state transition.
        //
        // Terminal-round fix: appeals cap at appealRound == 2 (JurorCourt.appeal
        // reverts AppealRoundsExhausted at >= 2), so after the terminal round NO
        // appeal can succeed and the usual 24h window is pure dead-wait that
        // delays the winner's payout/refund. Pass a 0-length window at the
        // terminal round → resolveDispute writes retrialDeadline == block.timestamp
        // and the `<`-guarded terminators (finalizeIfAppealWindowClosed /
        // executeAppealFallback) settle in the same block. Settlement stays
        // deferred + permissionless (M16: no funds move in rule()) — only the
        // dead wait is removed. getAppealRound returns the just-decided round here
        // (appeal() bumps it on filing; rule()/finalize don't change it).
        uint48 window = _disputeAppealRound(_disputeID) >= 2 ? uint48(0) : appealWindow;
        escrowState.resolveDispute(escrowId, msg.sender, _ruling, window);

        // No-majority verdict → escrow lands in AwaitingRetrial (EscrowLib
        // .resolveDispute), opening the 24h retrial / tie-appeal window.
        if (_ruling == 0) {
            emit RetrialTriggered(escrowId, _disputeID);
        }

        emit Ruling(arbitratorContract, _disputeID, _ruling);
    }

    /// @notice File an appeal on a dispute in its 24h appeal window.
    ///         Majority-verdict path (loser-only): caller's resolved wallet
    ///         must equal the prior-round loser; `msg.value` must equal the
    ///         round-specific cost (`2× / 4× snapshotCourtCostWei`). Half
    ///         tops up the appellant's own court-stake side; the other half
    ///         is a contingent contribution to the opposing side that
    ///         refunds only if the appellant is the final loser.
    ///         Tie / no-majority path (buyer-only): `msg.value` must be 0;
    ///         stakes carry over and no `RoundContribution` is written.
    /// @param escrowId The disputed escrow.
    /// @param newTier  v1 ABI-prep only — cross-tier escalation is degenerate
    ///                 in v1; the JurorCourt reverts non-Small at the
    ///                 surfaced extraData decode.
    function appeal(uint256 escrowId, JurorCourt.CourtTier newTier) external payable nonReentrant {
        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        Listing storage listing = listings[escrow.itemIdx];

        EscrowLib.Status status = escrow.status;
        bool isMajority = status == EscrowLib.Status.AwaitingFinalization;
        bool isTie = status == EscrowLib.Status.AwaitingRetrial;
        if (!isMajority && !isTie) revert NotInAppealableState();
        if (block.timestamp > escrow.retrialDeadline) revert AppealWindowClosed();

        // We re-derive the disputeId from the round-0 mapping: each dispute
        // ID is unique per escrow because `createDispute` increments
        // `nextDisputeId` and we never reuse it. We index via the JurorCourt
        // side: `IArbitrator.currentRuling(disputeId)` doesn't give us a
        // reverse lookup, but we stored the disputeId in `disputeToEscrow`
        // — walk it via the dispute snapshot below.
        uint256 disputeID = _disputeIdForEscrow(escrowId);
        // M22.2b (M1): accept a wallet-direct OR proxy buyer-appellant. The
        // short-circuit is load-bearing — a wallet-direct buyer has
        // `msg.sender == escrow.buyer` (an EOA) and takes the `msg.sender`
        // branch, never calling `_resolveWallet()` (which reverts on an EOA);
        // a proxy-buy buyer has `escrow.buyer == proxy == msg.sender` and also
        // matches. The publisher branch stays proxy-only: a publisher's
        // `msg.sender != escrow.buyer`, so it still resolves via
        // `_resolveWallet()` (an EOA publisher still reverts) and `wallet`
        // yields the publisher wallet on that path unchanged. `escrow.buyer`
        // storage is untouched (B1 buy/raise are intentionally wallet-direct).
        address wallet = (msg.sender == escrow.buyer) ? msg.sender : _resolveWallet();

        if (isMajority) {
            uint256 finalRuling = arbitratorContract.currentRuling(disputeID);
            // ruling 1 = seller wins → loser is buyer; ruling 2 = buyer wins
            // → loser is publisher (= seller).
            address loser = finalRuling == 1 ? escrow.buyer : listing.publisher;
            if (wallet != loser) revert OnlyLosingPartyMayAppeal();

            uint256 cost = arbitratorContract.appealCost(disputeID, "");
            if (msg.value != cost) revert InvalidAppealStake();

            // M22.8 (L2): SafeCast the appeal split. `cost` is the arbitrator's
            // appealCost (bounded), so defense-in-depth.
            uint128 ownTopUp = (cost / 2).toUint128();
            uint128 contingent = (cost - cost / 2).toUint128();

            // Symmetric per-round top-up. The own-top-up flows with the
            // appellant's stake; the contingent goes to the opposing side
            // and refunds at settle only if the appellant is final loser.
            //
            // M22.2a (H2): the publisher-side appeal ETH lands in the per-escrow
            // `publisherAppealHeldWei` bucket, NOT the shared `listing.stakedWei`.
            // After this function `listing.stakedWei` receives no appeal funds —
            // base deterrence stake only. `publisherCourtStakeWei` keeps shadowing
            // the publisher courtCost side (snapshot + bucket) for settlement math.
            if (wallet == listing.publisher) {
                publisherAppealHeldWei[escrowId] += ownTopUp;
                publisherCourtStakeWei[escrowId] += ownTopUp;
                buyerCourtStakeWei[escrowId] += contingent;
            } else {
                // Buyer appellant: own goes to buyer-side, contingent flows to
                // the publisher-side appeal-held bucket (de-shared from base).
                buyerCourtStakeWei[escrowId] += ownTopUp;
                publisherAppealHeldWei[escrowId] += contingent;
                publisherCourtStakeWei[escrowId] += contingent;
            }

            // Read appealRound BEFORE the JurorCourt bumps it so we write
            // into the correct (newly-current) round-slot.
            uint8 nextRound = _disputeAppealRound(disputeID) + 1;
            appealContributions[disputeID][nextRound] = RoundContribution({
                appellant: wallet,
                ownTopUpWei: ownTopUp,
                contingentToOpponentWei: contingent
            });
        } else {
            // Tie / no-majority appeal: buyer-only, msg.value must be 0.
            if (wallet != escrow.buyer) revert OnlyBuyerCanAppealTie();
            if (msg.value != 0) revert InvalidAppealStake();
            // No `RoundContribution` written (struct defaults to zero) — the
            // contingent walk in finalize naturally treats it as no-op.
        }

        escrowState.reopenForAppeal(escrowId);
        // `newTier` is ABI-prepped only; v1 still reverts non-Small at the
        // JurorCourt's extraData decode (cross-tier escalation = M19+).
        arbitratorContract.appeal(disputeID, abi.encode(newTier));
    }

    /// @notice Settle a majority verdict whose 24h appeal window has closed
    ///         without an appeal. Callable by anyone (no gating —
    ///         identical to `triggerDefaultFinalization`'s caller policy).
    ///         Applies the contingent-refund walk to the final ruling.
    function finalizeIfAppealWindowClosed(uint256 escrowId) external nonReentrant {
        EscrowLib.Escrow memory escrowPre = escrowState.escrows[escrowId];
        Listing storage listing = listings[escrowPre.itemIdx];

        if (escrowPre.status != EscrowLib.Status.AwaitingFinalization)
            revert NotInAppealableState();
        // `<` not `<=`: the terminal round (appealRound == 2) sets retrialDeadline
        // == block.timestamp (rule() passed a 0-length window), so the verdict is
        // finalizable in the same block — no dead 24h wait. Non-terminal rounds
        // set retrialDeadline = now + appealWindow, so this still blocks for the
        // full window.
        if (block.timestamp < escrowPre.retrialDeadline) revert AppealWindowStillOpen();

        uint256 disputeID = _disputeIdForEscrow(escrowId);
        uint256 ruling = arbitratorContract.currentRuling(disputeID);

        // Transition status + route escrow.amount to the winner. M22.3 (M6):
        // the reputation delta is read by EscrowLib from the buy-time
        // `escrow.reservedCoverageWei` snapshot, so appeal-driven growth of
        // `listing.stakedWei` doesn't inflate the publisher's stakeOnLoss /
        // stakeOnSuccess counter.
        escrowState.settleAtRuling(escrowId, ruling);

        (address[] memory majority, ) = IJurorCourt(address(arbitratorContract)).getJurorPayoutData(
            disputeID
        );

        _applyContingentSettlement(
            escrowId,
            escrowPre.itemIdx,
            disputeID,
            listing,
            escrowPre.buyer,
            ruling,
            majority
        );

        _unlockStake(escrowId);
    }

    /// @notice Final 50/50 fallback for an abandoned `AwaitingRetrial` whose
    ///         appeal window has closed without a further appeal — at appeal
    ///         round 1 (M22.2b/H3) or round 2. Splits `escrow.amount` evenly
    ///         between buyer and publisher; refunds every court-cost stake to
    ///         whoever paid it (including contingent contributions, which are
    ///         0 on the all-tie path); platform balance is intentionally
    ///         untouched per game-theory.md §"Appeals" closing paragraph — this
    ///         is the equilibrium that disincentivises griefing the appeal path.
    function executeAppealFallback(uint256 escrowId) external nonReentrant {
        EscrowLib.Escrow storage escrow = escrowState.escrows[escrowId];
        Listing storage listing = listings[escrow.itemIdx];

        if (escrow.status != EscrowLib.Status.AwaitingRetrial) revert NotInAppealableState();
        uint256 disputeID = _disputeIdForEscrow(escrowId);
        // M22.2b (H3): revert only at round 0 — a round-0 `AwaitingRetrial`
        // abandonment is owned by `triggerDefaultFinalization`. Round 1 (a
        // first appeal that tied, window closed) previously matched no
        // terminator and locked funds forever; it now routes into this same
        // 50/50 fallback body as round 2. The contingent walk below uses
        // `finalRound = _disputeAppealRound`, so round 1 drains the per-escrow
        // `publisherAppealHeldWei` bucket identically to round 2.
        if (_disputeAppealRound(disputeID) == 0) revert NotAtFallbackTrigger();
        // `<` not `<=`: mirrors finalizeIfAppealWindowClosed. A terminal
        // no-majority (appealRound == 2) carries retrialDeadline == block.timestamp
        // (0-length window from rule()), so the 50/50 fallback runs in the verdict
        // block — no dead wait. Round 1 (H3/M22.2b) still sets a full 24h window
        // and still blocks here. Round 0 is excluded above (NotAtFallbackTrigger).
        if (block.timestamp < escrow.retrialDeadline) revert AppealWindowStillOpen();

        // Walk contingent contributions: refund each appellant's contingent
        // contribution from the opposing side back to them. The all-tie path
        // (no majority verdicts across rounds) has no contributions and the
        // walk is a no-op — the simple "refund each side's accumulated
        // balance" rule then holds. On a mixed path (majority verdict
        // followed by tie rounds), contingent refunds redistribute so that
        // every contributor recovers what they paid (game-theory.md
        // §"Appeals" closing paragraph).
        uint8 finalRound = _disputeAppealRound(disputeID);
        for (uint8 r = 1; r <= finalRound; r++) {
            RoundContribution storage rc = appealContributions[disputeID][r];
            uint128 contingent = rc.contingentToOpponentWei;
            if (contingent == 0) continue;
            address appellant = rc.appellant;
            escrowState.pendingWithdrawals[appellant] += uint256(contingent);
            if (appellant == listing.publisher) {
                // publisher's contingent landed on buyer's side
                buyerCourtStakeWei[escrowId] -= contingent;
            } else {
                // buyer's contingent landed on the publisher-side appeal-held
                // bucket (M22.2a/H2: de-shared from listing.stakedWei) — drain
                // it from there. The old unclamped `listing.stakedWei -=
                // contingent` underflowed (permanent lock) once a concurrent
                // escrow had drained the shared base below this contingent.
                publisherAppealHeldWei[escrowId] -= contingent;
                publisherCourtStakeWei[escrowId] -= contingent;
            }
        }

        // Refund the remaining balances. Buyer gets their court-stake side +
        // their initial deterrence. The publisher gets BOTH residuals, each
        // routed to the same wallet (escrow.seller == listing.publisher):
        //   • base deterrence stake (listing.stakedWei) — untouched by appeals
        //     since H2, refunds in full on the 50/50 fallback;
        //   • appeal-held residual (publisherAppealHeldWei) — the publisher's
        //     own appeal top-ups that survive after the contingent walk drained
        //     the buyer's contingents above.
        escrowState.pendingWithdrawals[escrow.buyer] +=
            uint256(buyerCourtStakeWei[escrowId]) + uint256(listing.snapshotDeterrenceWei);
        uint128 stake = listing.stakedWei;
        listing.stakedWei = 0;
        // M22.4 (M-REP): base deterrence stake leaves the aggregate. The
        // subsequent `_unlockStake` sold-out branch is a no-op (stakedWei == 0
        // already), so there is no double-decrement.
        publisherLockedStakeWei[listing.publisher] -= uint256(stake);
        uint128 appealResidual = publisherAppealHeldWei[escrowId];
        escrowState.pendingWithdrawals[escrow.seller] += uint256(stake) + uint256(appealResidual);

        // 50/50 split of the listing price.
        uint256 half = uint256(escrow.amount) / 2;
        uint256 buyerHalf = uint256(escrow.amount) - half;
        escrowState.pendingWithdrawals[escrow.buyer] += buyerHalf;
        escrowState.pendingWithdrawals[escrow.seller] += half;

        buyerCourtStakeWei[escrowId] = 0;
        publisherCourtStakeWei[escrowId] = 0;
        publisherAppealHeldWei[escrowId] = 0;

        // Terminal marker for the escrow + liveEscrowCount decrement.
        // The status name is shared with the seller-wins path; we already
        // moved funds and zeroed `listing.stakedWei`, so `_unlockStake`'s
        // sold-out branch is a no-op. game-theory.md §"Appeals" closing:
        // "Nothing goes to the platform" — `feeStoreBalanceWei` untouched.
        // M21.1: flag the 50/50 fallback so the frontend can distinguish it from
        // a genuine publisher win (both set DisputeEndedPublisherWon).
        wasFallback[escrowId] = true;
        escrow.status = EscrowLib.Status.DisputeEndedPublisherWon;
        _unlockStake(escrowId);

        emit Ruling(arbitratorContract, disputeID, 0);
        emit FallbackSettled(escrowId, disputeID);
    }

    /// @notice Settle helper: the contingent-refund walk + juror/platform
    ///         routing for `finalizeIfAppealWindowClosed`. Kept separate so
    ///         the body of finalize fits inside the stack-depth budget after
    ///         the local snapshots.
    function _applyContingentSettlement(
        uint256 escrowId,
        uint64 listingIdx,
        uint256 disputeID,
        Listing storage listing,
        address buyer,
        uint256 ruling,
        address[] memory majority
    ) internal {
        uint256 deterrenceWei = uint256(listing.snapshotDeterrenceWei);

        // Walk per-round contributions to compute the loser's contingent
        // refund — sum of contingents whose appellant is the final loser.
        address loser = ruling == 2 ? listing.publisher : buyer;
        uint256 loserContingentRefund;
        uint8 finalRound = _disputeAppealRound(disputeID);
        for (uint8 r = 1; r <= finalRound; r++) {
            RoundContribution storage rc = appealContributions[disputeID][r];
            if (rc.appellant == loser) {
                loserContingentRefund += uint256(rc.contingentToOpponentWei);
            }
        }

        if (ruling == 2) {
            // BUYER WINS (publisher loses). Jurors paid the full publisher
            // court-stake side (= publisherCourtStakeWei = snapshot + appeal-
            // held). Platform paid from publisher's deterrence. The juror pool
            // is funded from three sources, NOT all from the shared base:
            //   • the snapshot (base-backed) courtCost → `listing.stakedWei`,
            //     clamped to the §3.1.5-diluted base available (under-staked
            //     gap funded by buyer's prepaid courtCost — the SR1 invariant);
            //   • the appeal-held portion → `publisherAppealHeldWei` (M22.2a/H2
            //     de-shared bucket; per-escrow, always fully available — its
            //     drain can never desync a concurrent escrow's base).
            uint256 jurorPool = uint256(publisherCourtStakeWei[escrowId]);
            // H2: the §3.1.5 base-slash clamp now operates on the BASE-backed
            // snapshot portion only (jurorPool − appealHeld), since the appeal-
            // held portion no longer lives in `listing.stakedWei`. With no
            // appeals appealHeld == 0 ⇒ baseCourtCost == jurorPool (the §6.10
            // dilution guard is unchanged).
            uint256 appealHeld = uint256(publisherAppealHeldWei[escrowId]);
            uint256 baseCourtCost = jurorPool - appealHeld;
            // M22.3 (M-COVER): cap the BASE draw at this escrow's own reserved
            // coverage + whatever base is currently free — NOT the whole
            // `listing.stakedWei`, part of which is reserved to concurrent
            // escrows. `drawableBase = reservedCoverageWei + (stakedWei −
            // reservedStakeWei) ≤ stakedWei`, so the `listing.stakedWei -=`
            // below cannot underflow and `stakedWei ≥ reservedStakeWei` survives
            // (after this escrow's reservation is released in `_unlockStake`).
            // This LAYERS on the H2 base-only slash: only the base-backed
            // snapshot+deterrence portion is capped; the per-escrow
            // `publisherAppealHeldWei` bucket is always fully available and is
            // never reserved (M22.2a carry-forward). Floor-0 buys
            // (reservedCoverageWei == reservedStakeWei == 0) ⇒ drawableBase ==
            // stakedWei, i.e. identical to the pre-M-COVER §3.1.5 clamp.
            uint256 freeBase = uint256(listing.stakedWei) - uint256(reservedStakeWei[listingIdx]);
            uint256 drawableBase =
                uint256(escrowState.escrows[escrowId].reservedCoverageWei) + freeBase;
            uint256 fromStakeJurors = baseCourtCost > drawableBase ? drawableBase : baseCourtCost;
            uint256 drawableLeftAfterJurors = drawableBase - fromStakeJurors;
            uint256 fromStakePlatform =
                drawableLeftAfterJurors > deterrenceWei ? deterrenceWei : drawableLeftAfterJurors;
            uint256 slashedBase = fromStakeJurors + fromStakePlatform;
            // M22.8 (L2): SafeCast. `slashedBase <= drawableBase <= stakedWei`
            // (uint128) by construction, so defense-in-depth.
            listing.stakedWei -= slashedBase.toUint128();
            // M22.4 (M-REP): the slashed base leaves the aggregate.
            publisherLockedStakeWei[listing.publisher] -= slashedBase;
            emit StakeSlashed(listingIdx, escrowId, slashedBase);

            // Jurors paid the full jurorPool: fromStakeJurors (base) + appealHeld
            // (bucket) + buyerCourtCostGap (buyer prepaid). The gap is the
            // SHORTFALL in the base-backed snapshot portion only — the appeal-
            // held portion is always covered by the bucket, so it is NOT part
            // of the gap (pre-H2 it used jurorPool here, which underflowed
            // `buyerCourtRefund` once a concurrent escrow drained the base).
            uint256 buyerCourtCostGap = baseCourtCost - fromStakeJurors;
            if (majority.length > 0) {
                uint256 payoutPerJuror = jurorPool / majority.length;
                for (uint i = 0; i < majority.length; i++) {
                    escrowState.pendingWithdrawals[majority[i]] += payoutPerJuror;
                }
                // M22.0 (L5): sweep the indivisible remainder to the fee store
                // so no wei is stranded — keeps the solvency books exactly tight
                // (precondition for M22.1's exact balance equation).
                escrowState.feeStoreBalanceWei += jurorPool - payoutPerJuror * majority.length;
            } else {
                escrowState.feeStoreBalanceWei += jurorPool;
            }
            escrowState.feeStoreBalanceWei += fromStakePlatform;

            // Buyer's refund:
            //   (a) buyer's deterrence (D) refunds in full;
            //   (b) buyer's court-stake side returns to buyer LESS the
            //       publisher's contingent that stayed on buyer's side
            //       (loserContingentRefund — publisher = loser);
            //   (c) the under-staked gap (buyerCourtCostGap) is what the
            //       buyer "loses" funding jurors directly per SR1.
            uint256 buyerCourtRefund =
                uint256(buyerCourtStakeWei[escrowId]) - loserContingentRefund - buyerCourtCostGap;
            escrowState.pendingWithdrawals[buyer] += deterrenceWei + buyerCourtRefund;

            // Loser contingent refund (publisher) — their contributions to
            // buyer's side return to them.
            if (loserContingentRefund > 0) {
                escrowState.pendingWithdrawals[listing.publisher] += loserContingentRefund;
            }
            // Drain bookkeeping. H2: the appeal-held bucket was consumed into
            // the juror pool above — zero it alongside the court-stake slots.
            publisherCourtStakeWei[escrowId] = 0;
            buyerCourtStakeWei[escrowId] = 0;
            publisherAppealHeldWei[escrowId] = 0;
        } else {
            // SELLER WINS (buyer loses). Jurors paid from buyer's court-
            // stake side; platform paid buyer's deterrence. Publisher keeps
            // their initial-snapshot court-stake in `listing.stakedWei`
            // (SR1: untouched on seller-wins — `_unlockStake` returns it on
            // the sold-out branch). Only appeal-driven additions resolve here:
            // publisher's own appeal top-ups refund to publisher; buyer's
            // contingent contribs (buyer = loser) refund to buyer. M22.2a (H2):
            // both now drain from the per-escrow `publisherAppealHeldWei`
            // bucket (not the shared `listing.stakedWei`), so `listing.stakedWei`
            // is left fully intact on a seller win — no clamp can mask a
            // cross-escrow base drain here any more.
            uint256 jurorPool = uint256(buyerCourtStakeWei[escrowId]);
            if (majority.length > 0) {
                uint256 payoutPerJuror = jurorPool / majority.length;
                for (uint i = 0; i < majority.length; i++) {
                    escrowState.pendingWithdrawals[majority[i]] += payoutPerJuror;
                }
                // M22.0 (L5): sweep the indivisible remainder to the fee store
                // so no wei is stranded — keeps the solvency books exactly tight
                // (precondition for M22.1's exact balance equation).
                escrowState.feeStoreBalanceWei += jurorPool - payoutPerJuror * majority.length;
            } else {
                escrowState.feeStoreBalanceWei += jurorPool;
            }
            escrowState.feeStoreBalanceWei += deterrenceWei;
            emit BuyerFeeSlashed(listingIdx, escrowId, jurorPool + deterrenceWei);

            // Refund publisher's own appeal top-ups (the portion of
            // publisher-side growth that the publisher actually paid in,
            // separate from buyer's contingent contribs which refund to
            // buyer below). Initial snapshotCourtCostWei stays in
            // `listing.stakedWei` so the SR1 invariant (stake untouched on
            // seller-wins) holds at round 0.
            //
            //   publisherCourtStakeWei = snapshot + publisher own + buyer contingent
            //   publisherAppealOwn     = publisher own = publisherCourtStakeWei
            //                            - snapshot - loserContingentRefund.
            //
            // (loserContingentRefund is the buyer-as-loser's contingent
            // contribs that went to publisher's side.)
            uint256 publisherAppealOwn =
                uint256(publisherCourtStakeWei[escrowId]) -
                    uint256(listing.snapshotCourtCostWei) -
                    loserContingentRefund;
            // H2: the appeal-held bucket holds EXACTLY this escrow's appeal
            // portion (publisher own + buyer contingent == publisherAppealOwn
            // + loserContingentRefund). Drain it from the per-escrow bucket
            // (which zeroes it and reverts on any drift) — the old masking
            // clamp against `listing.stakedWei` is deleted: with appeal funds
            // de-shared, a refund can never exceed the per-escrow bucket, so
            // the only thing the clamp ever did was hide the H2 insolvency
            // (clamped deduction + full refund). `listing.stakedWei` (base
            // deterrence stake) is untouched on a seller win (SR1).
            uint256 stakeDeduction = publisherAppealOwn + loserContingentRefund;
            // M22.8 (L2): SafeCast. The bucket holds EXACTLY this escrow's appeal
            // portion (== stakeDeduction) by construction, so defense-in-depth.
            publisherAppealHeldWei[escrowId] -= stakeDeduction.toUint128();

            if (publisherAppealOwn > 0) {
                escrowState.pendingWithdrawals[listing.publisher] += publisherAppealOwn;
            }
            if (loserContingentRefund > 0) {
                escrowState.pendingWithdrawals[buyer] += loserContingentRefund;
            }
            publisherCourtStakeWei[escrowId] = 0;
            buyerCourtStakeWei[escrowId] = 0;
        }
    }

    function _disputeIdForEscrow(uint256 escrowId) internal view returns (uint256) {
        uint256 disputeIdPlusOne = escrowDispute[escrowId];
        if (disputeIdPlusOne == 0) revert NotInAppealableState();
        return disputeIdPlusOne - 1;
    }

    function _disputeAppealRound(uint256 disputeID) internal view returns (uint8) {
        return IJurorCourt(address(arbitratorContract)).getAppealRound(disputeID);
    }

    error DefaultFinalizationOnlyIfNoDispute();

    function triggerDefaultFinalization(uint256 escrowId) external {
        if (_disputeAppealRound(_disputeIdForEscrow(escrowId)) != 0)
            revert DefaultFinalizationOnlyIfNoDispute();

        // M22.4 (M7): `forceFinalize` queues the escrowed amount to the seller
        // but credits ZERO success reputation — a no-majority verdict the buyer
        // abandons is court indecision, not a clean settled deal.
        escrowState.forceFinalize(escrowId);

        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];

        // M22.4 (M7): split the abandoned `buyerDisputeFee` instead of routing
        // it all to platform. Court indecision ≠ proven buyer fault, so refund
        // the buyer's deterrence (wallet-only payout, SR1 — `escrow.buyer` is the
        // wallet-direct B1 buyer) and credit the platform ONLY the courtCost.
        // `triggerDefaultFinalization` runs at round 0 only (guard above), where
        // `buyerDisputeFee == snapshotCourtCost + snapshotDeterrence`, so the
        // split is exact and conserves the held fee. Jurors receive nothing
        // (unchanged). listing.stakedWei untouched. See game-theory.md.
        uint256 deterrence = uint256(listings[escrow.itemIdx].snapshotDeterrenceWei);
        uint256 courtCost = uint256(escrow.buyerDisputeFee) - deterrence;
        escrowState.pendingWithdrawals[escrow.buyer] += deterrence;
        escrowState.feeStoreBalanceWei += courtCost;

        // Round-0 mappings shadow ETH held in escrow.buyerDisputeFee /
        // listing.stakedWei (no separately-held court-cost ETH at round 0).
        // Zero them for parity with executeAppealFallback /
        // _applyContingentSettlement so stale slots never leak into future
        // accounting reads.
        publisherCourtStakeWei[escrowId] = 0;
        buyerCourtStakeWei[escrowId] = 0;

        _unlockStake(escrowId);
        emit DefaultFinalized(escrowId);
    }

    function getTrustValue(uint64 listingIdx) public view returns (uint256) {
        Listing memory listing = listings[listingIdx];
        address publisher = listing.publisher;

        uint256 courtCostWei = uint256(listing.snapshotCourtCostWei);
        uint256 deterrenceWei = uint256(listing.snapshotDeterrenceWei);

        // M22.4 (M-REP): the liquid term measures only FREE (unreserved) base
        // stake — coverage already committed to live escrows is not a fresh
        // guarantee for the next buyer. M22.3 invariant `reservedStakeWei ≤
        // stakedWei` holds at every settled point, so this cannot underflow.
        uint256 freeStake = uint256(listing.stakedWei) - uint256(reservedStakeWei[listingIdx]);

        uint256 stakeOnSuccess = escrowState.publisherStakeOnSuccess[publisher];
        uint256 stakeOnLoss = escrowState.publisherStakeOnLoss[publisher];

        // R_n is publisher-level: reputation built on settled deals (capped
        // at per-listing perfect-trust on each contribution) and reduced by
        // 10× the on-loss stake (game-theory.md §"On the workings of trust
        // value").
        uint256 rn = 0;
        if (stakeOnSuccess > 10 * stakeOnLoss) {
            rn = stakeOnSuccess - 10 * stakeOnLoss;
        }

        // M22.4 (M-REP): cap the displayed reputation at the slashable capital
        // the publisher CURRENTLY locks across all their listings. You cannot
        // display reputation you no longer back — kills the H1 farm-then-reclaim
        // (reclaim → aggregate drops → rep drops) and fixes H4's multi-copy
        // overstatement. `>` (not `>=`) so an exactly-backed `rn` is unchanged.
        uint256 lockedStake = publisherLockedStakeWei[publisher];
        if (rn > lockedStake) rn = lockedStake;

        uint256 liquidGuarantee;
        if (courtCostWei == 0) {
            liquidGuarantee = 10000;
        } else {
            liquidGuarantee = (freeStake * 10000) / courtCostWei;
            if (liquidGuarantee > 10000) liquidGuarantee = 10000;
        }

        uint256 totalTarget = courtCostWei + deterrenceWei;
        uint256 honestyGuarantee;
        if (totalTarget == 0) {
            honestyGuarantee = 10000;
        } else {
            honestyGuarantee = ((freeStake + rn) * 10000) / totalTarget;
            if (honestyGuarantee > 10000) honestyGuarantee = 10000;
        }

        return (liquidGuarantee / 2) + (honestyGuarantee / 2);
    }

    /// @notice M23.0: the per-listing average-rating aggregate — a soft,
    ///         supplementary trust signal (game-theory.md §"On the workings of
    ///         trust value"), distinct from the hard `getTrustValue` coverage
    ///         metric. Accumulated only on the RATED success path
    ///         (`EscrowLib.approveDelivery`); auto-settled deals (the 255
    ///         sentinel) and disputed sales contribute nothing, so `count` is
    ///         the number of genuine 0–10 ratings. The frontend renders
    ///         `sum / count`. Reads the delegatecall-linked `escrowState` slot
    ///         directly, exactly as `getTrustValue` reads `publisherStakeOnSuccess`.
    /// @param listingIdx the listing index (== `escrow.itemIdx`).
    /// @return sum   the running sum of all 0–10 ratings on this listing.
    /// @return count the number of rated, approved deals on this listing.
    function getListingRating(
        uint64 listingIdx
    ) external view returns (uint256 sum, uint256 count) {
        EscrowLib.RatingAgg storage agg = escrowState.listingRatings[listingIdx];
        return (agg.sum, agg.count);
    }

    function withdrawFromEscrow() external nonReentrant {
        uint256 amountToWithdraw = escrowState.processWithdrawal(msg.sender);
        // arbitrary-send-eth FP: pull-to-self (nonReentrant, CEI).
        // slither-disable-next-line arbitrary-send-eth
        (bool success, ) = msg.sender.call{value: amountToWithdraw}("");
        if (!success) revert PaymentFailed();
    }

    function getEscrow(uint256 escrowId) external view returns (EscrowLib.Escrow memory) {
        return escrowState.escrows[escrowId];
    }

    function getPendingBalance(address user) external view returns (uint256) {
        return escrowState.pendingWithdrawals[user];
    }

    function allowBuyerToAccess(uint64 listingIdx) public {
        if (listingReleasedTo[listingIdx][msg.sender]) revert AlreadyReleased();

        uint64 boughtAtBlock = buyerToBlockNumberAtSale[listingIdx][msg.sender];
        if (boughtAtBlock == 0) revert SenderDidntBuyIt();

        Listing memory listing = listings[listingIdx];

        if (
            (listing.releaseStrategy == ReleaseStrategy.SafeFinality &&
                block.number > boughtAtBlock + safeFinalityBlocks) ||
            (listing.releaseStrategy == ReleaseStrategy.HardFinality &&
                block.number > boughtAtBlock + hardFinalityBlocks)
        ) {
            FHE.allow(listing.keyCt, msg.sender);
            listingReleasedTo[listingIdx][msg.sender] = true;
        } else {
            revert FinalityNotSatisfied();
        }
    }

    function getListing(uint64 idx) public view returns (Listing memory) {
        return listings[idx];
    }

    uint16 private constant MAX_LISTINGS_IN_FETCH = 20;

    /// @notice Fetches a page of listings via the doubly-linked list, paired with
    ///         their array indices so callers can feed `listingIdx` into `buyListing`.
    /// @param nodeIdxStart The starting node index (typically a sentinel: 0 unsold, 1 sold, 2 delisted, 3 under-staked active).
    /// @param cnt Maximum number of listings to return (capped at MAX_LISTINGS_IN_FETCH).
    /// @param isSearchDirectionPast If true, walks `prev` (newest-first when starting from a sentinel head);
    ///                              if false, walks `next` (oldest-first).
    /// @return listingsOut The fetched Listing structs, in traversal order.
    /// @return idxsOut Parallel array of indices into the `listings` storage array; `idxsOut[i]`
    ///                 is the canonical `listingIdx` for `listingsOut[i]` and can be passed to
    ///                 `buyListing`.
    function getListings(
        uint64 nodeIdxStart,
        uint16 cnt,
        bool isSearchDirectionPast
    ) public view returns (Listing[] memory listingsOut, uint64[] memory idxsOut) {
        if (cnt == 0 || cnt > MAX_LISTINGS_IN_FETCH)
            revert CantFetchMoreListingsThan(MAX_LISTINGS_IN_FETCH);

        DoublyLinkedListingsLib.ListingNode memory currNode = linkedListings.nodes[nodeIdxStart];

        Listing[] memory tempRes = new Listing[](cnt);
        uint64[] memory tempIdxs = new uint64[](cnt);
        uint16 actualCount = 0;

        if (isSearchDirectionPast) {
            for (uint16 i = 0; i < cnt && currNode.prev > 3; ++i) {
                uint64 li = DoublyLinkedListingsLib.getListingIdxFromNodeIdx(currNode.prev);
                tempRes[actualCount] = listings[li];
                tempIdxs[actualCount] = li;
                currNode = linkedListings.nodes[currNode.prev];
                actualCount++;
            }
        } else {
            for (uint16 i = 0; i < cnt && currNode.next > 3; ++i) {
                uint64 li = DoublyLinkedListingsLib.getListingIdxFromNodeIdx(currNode.next);
                tempRes[actualCount] = listings[li];
                tempIdxs[actualCount] = li;
                currNode = linkedListings.nodes[currNode.next];
                actualCount++;
            }
        }

        listingsOut = new Listing[](actualCount);
        idxsOut = new uint64[](actualCount);
        for (uint16 i = 0; i < actualCount; ++i) {
            listingsOut[i] = tempRes[i];
            idxsOut[i] = tempIdxs[i];
        }
    }

    /// @notice M24.6 (S3): the live number of listings in a sentinel's list.
    ///         Passthrough to the `internal` lib view (`linkedListings` is
    ///         `private`). Powers the frontend "showing X of Y" total, the
    ///         pagination terminal condition, the under-staked count, and the
    ///         publisher-gallery total (all consumed in M24.7).
    /// @param listId 0 unsold, 1 sold, 2 delisted, 3 under-staked active
    ///        (reverts `SentinelIdxOOB` for `listId >= 4`).
    function sentinelLength(uint8 listId) external view returns (uint64) {
        return linkedListings.sentinelLength(listId);
    }

    uint16 private constant MAX_BUYER_ESCROWS_IN_FETCH = 100;

    /// @notice M21.1: number of escrows (purchases) the buyer holds. Backs the
    ///         frontend "all my purchases" enumeration (M21.2 site 1).
    /// @param buyer The buyer wallet (the `msg.sender` of each `buyListing`).
    /// @return The length of the buyer's escrow index.
    function getBuyerPurchaseCount(address buyer) external view returns (uint256) {
        return buyerEscrows[buyer].length;
    }

    /// @notice M21.1: a page of the buyer's escrowIds, oldest-first (append
    ///         order). Mirrors the `getListings` capped-fetch idiom.
    /// @param buyer The buyer wallet.
    /// @param start Index into the buyer's escrow array to start from; `start >=
    ///              length` returns an empty array (not a revert).
    /// @param count Maximum number of escrowIds to return, capped at
    ///              `MAX_BUYER_ESCROWS_IN_FETCH` (0 or above-cap reverts).
    /// @return out The escrowIds in `[start, start + count)` clamped to length.
    function getBuyerEscrows(
        address buyer,
        uint256 start,
        uint256 count
    ) external view returns (uint256[] memory out) {
        if (count == 0 || count > MAX_BUYER_ESCROWS_IN_FETCH)
            revert CantFetchMoreEscrowsThan(MAX_BUYER_ESCROWS_IN_FETCH);

        uint256[] storage all = buyerEscrows[buyer];
        uint256 len = all.length;
        if (start >= len) return new uint256[](0);

        uint256 end = start + count;
        if (end > len) end = len;
        out = new uint256[](end - start);
        for (uint256 i = 0; i < out.length; ++i) {
            out[i] = all[start + i];
        }
    }

    uint16 private constant MAX_LISTING_ESCROWS_IN_FETCH = 100;

    /// @notice M24.6 (S2a): number of escrows (purchases) recorded against a
    ///         listing. Backs the publisher dispute surface's deterministic
    ///         per-listing enumeration (M24.7's `findListingEscrows`).
    /// @param listingIdx The listing's canonical index.
    /// @return The length of the listing's escrow index.
    function getListingEscrowCount(uint64 listingIdx) external view returns (uint256) {
        return listingEscrows[listingIdx].length;
    }

    /// @notice M24.6 (S2a): a page of a listing's escrowIds, oldest-first
    ///         (append order). Mirrors `getBuyerEscrows` exactly.
    /// @param listingIdx The listing's canonical index.
    /// @param start Index into the listing's escrow array to start from; `start
    ///              >= length` returns an empty array (not a revert).
    /// @param count Maximum number of escrowIds to return, capped at
    ///              `MAX_LISTING_ESCROWS_IN_FETCH` (0 or above-cap reverts).
    /// @return out The escrowIds in `[start, start + count)` clamped to length.
    function getListingEscrows(
        uint64 listingIdx,
        uint256 start,
        uint256 count
    ) external view returns (uint256[] memory out) {
        if (count == 0 || count > MAX_LISTING_ESCROWS_IN_FETCH)
            revert CantFetchMoreEscrowsThan(MAX_LISTING_ESCROWS_IN_FETCH);

        uint256[] storage all = listingEscrows[listingIdx];
        uint256 len = all.length;
        if (start >= len) return new uint256[](0);

        uint256 end = start + count;
        if (end > len) end = len;
        out = new uint256[](end - start);
        for (uint256 i = 0; i < out.length; ++i) {
            out[i] = all[start + i];
        }
    }
}
