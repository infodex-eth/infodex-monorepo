// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {FHE, euint128, externalEuint128} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {DoublyLinkedListingsLib} from "./DoublyLinkedListingsLib.sol";
import {EscrowLib} from "./EscrowLib.sol";
import {IArbitrable} from "./IArbitrable.sol";
import {IArbitrator} from "./IArbitrator.sol";
import {JurorCourt} from "./JurorCourt.sol";
import {BurnerProxy} from "./BurnerProxy.sol";
import {BurnerRegistry} from "./BurnerRegistry.sol";

interface IJurorCourt is IArbitrator {
    function getJurorPayoutData(
        uint256 disputeID
    ) external view returns (address[] memory majority, address[] memory minority);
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

    mapping(uint64 listingIdx => mapping(address buyer => uint64)) private buyerToBlockNumberAtSale;
    mapping(uint64 listingIdx => mapping(address buyer => bool)) private listingReleasedTo;

    /**
     * //////////////////////////////////////////
     *                 PUBLISHER
     * //////////////////////////////////////////
     */

    struct Publisher {
        address selfAddress;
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

    /// @notice Registry resolving a burner EOA to the wallet that authorised it.
    ///         Consulted by `createListing` to scope the FHE ACL grant (and
    ///         the publisher identity) to the underlying wallet rather than
    ///         the calling `BurnerProxy`. See M4 in
    ///         `LISTING_FLOW_ROADMAP.md`.
    BurnerRegistry public burnerRegistry;

    uint256 private constant ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000;
    // Wei-denominated base court cost per STAKE_REDESIGN_SPEC.md §3.3.1 and
    // game-theory.md §"Court tiers" (Small base). Pinned in wei so dispute
    // payouts do not drift with a future ETH/USD oracle.
    uint256 private constant BASE_COURT_COST_WEI = 0.0025 ether;

    constructor() {
        linkedListings.initialize();
        publishers.push(Publisher({selfAddress: address(0), listingsIdxs: new uint64[](0)}));
        publishers.push(Publisher({selfAddress: msg.sender, listingsIdxs: new uint64[](0)}));
        publisherToIdx[msg.sender] = 1;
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
    error SenderDidntBuyIt();
    error AlreadyReleased();
    error FinalityNotSatisfied();
    error CantFetchMoreListingsThan(uint16);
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

    modifier isOg() {
        if (publisherToIdx[msg.sender] != 1) revert NotOg();
        _;
    }

    function setArbitrator(address _arbitrator) external isOg {
        arbitratorContract = IArbitrator(_arbitrator);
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

    function ogWithdraw() public isOg nonReentrant {
        if (escrowState.feeStoreBalanceWei == 0) revert FeeBalanceIs0();
        uint256 amount = escrowState.feeStoreBalanceWei;
        escrowState.feeStoreBalanceWei = 0;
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

    function addSelfPublisher() public {
        if (publisherToIdx[msg.sender] != 0) revert AlreadyAPublisher();

        uint64 idx = uint64(publishers.length);
        publishers.push(Publisher({selfAddress: msg.sender, listingsIdxs: new uint64[](0)}));
        publisherToIdx[msg.sender] = idx;
    }

    event ListingPosted(
        address indexed publisher,
        uint64 indexed listingIdx,
        ReleaseStrategy indexed releaseStrategy,
        uint64 priceCentsUSD,
        NumCopiesCategory copies,
        uint64 numCopies,
        uint64 blockTimestampWhenPosted
    );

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
        // the percentage components remain price-proportional.
        uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);
        uint128 courtCostWei = uint128(
            BASE_COURT_COST_WEI + ((uint256(priceCentsUSD) * 3) / 100) * weiPerCent
        );
        uint128 deterrenceWei = uint128(((uint256(priceCentsUSD) * 10) / 100) * weiPerCent);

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
            publishers.push(Publisher({selfAddress: wallet, listingsIdxs: new uint64[](0)}));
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
                stakedWei: uint128(msg.value),
                snapshotCourtCostWei: courtCostWei,
                snapshotDeterrenceWei: deterrenceWei
            })
        );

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
        wallet = registry.burnerOwner(burnerEOA);
        if (wallet == address(0)) revert BurnerNotRegistered();
    }

    /// @notice Per-listing perfect-trust cap used to bound the on-chain slash
    ///         (in `rule`) and the reputation increment (passed to EscrowLib)
    ///         per game-theory.md §"On the workings of trust value".
    function _capWei(Listing storage listing) internal view returns (uint128) {
        uint256 ceiling = uint256(listing.snapshotCourtCostWei) +
            uint256(listing.snapshotDeterrenceWei);
        if (uint256(listing.stakedWei) < ceiling) {
            return listing.stakedWei;
        }
        return uint128(ceiling);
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
        uint128 stakeAfter = stakeBefore + uint128(msg.value);
        listing.stakedWei = stakeAfter;

        uint256 threshold = uint256(listing.snapshotCourtCostWei) +
            uint256(listing.snapshotDeterrenceWei);
        if (uint256(stakeBefore) < threshold && uint256(stakeAfter) >= threshold) {
            linkedListings.moveToFullyStaked(listingIdx);
        }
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
        listing.status = ListingStatus.Delisted;
        linkedListings.moveToDelisted(listingIdx);

        if (stake > 0) {
            (bool refunded, ) = msg.sender.call{value: stake}("");
            if (!refunded) revert PaymentFailed();
        }
    }

    function buyListing(uint64 listingIdx) external payable nonReentrant {
        if (buyerToBlockNumberAtSale[listingIdx][msg.sender] != 0) revert SenderAlreadyBoughtIt();

        Listing memory listing = listings[listingIdx];
        if (listing.status != ListingStatus.Active) revert ListingIsSoldOut();

        uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);
        uint256 costWei = uint256(listing.priceCentsUSD) * weiPerCent;

        if (msg.value < costWei) revert InsufficientFunds();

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

        if (listing.releaseStrategy == ReleaseStrategy.SoftFinality) {
            FHE.allow(listing.keyCt, msg.sender);
            listingReleasedTo[listingIdx][msg.sender] = true;
        }

        // SR1: F_L_i = 0. The full price routes to escrow; platform revenue
        // is sourced solely from dispute deterrence. SR4 (game-theory.md
        // §"Court" opening paragraph): the dispute-raise window is a flat
        // 24h.
        escrowState.createEscrow(
            msg.sender,
            listing.publisher,
            address(arbitratorContract),
            listingIdx,
            uint96(costWei),
            24 hours
        );

        uint256 excess = msg.value - costWei;
        if (excess > 0) {
            (bool refunded, ) = msg.sender.call{value: excess}("");
            if (!refunded) revert PaymentFailed();
        }
    }

    function raiseDispute(uint256 escrowId, JurorCourt.CourtTier tier) external payable {
        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        Listing memory listing = listings[escrow.itemIdx];

        // SR1: buyer pays exactly what the publisher staked at create time.
        // game-theory.md §"Court tiers" v1: the buyer picks the tier; v1
        // only accepts `Small` (JurorCourt.arbitrationCost reverts
        // UnsupportedTierInV1 on Medium/Large). The snapshot already covers
        // the publisher's chosen tier at create time — v2 revisits when
        // cross-tier-at-raise needs a price delta.
        uint256 totalCost = uint256(listing.snapshotCourtCostWei) +
            uint256(listing.snapshotDeterrenceWei);

        if (msg.value < totalCost) revert InsufficientFunds();

        // SR4: extraData carries `(courtCostWei, tier)`; both
        // `arbitrationCost` and `createDispute` on JurorCourt reject
        // non-Small tiers, so v1 fails fast at the createDispute call below.
        bytes memory extraData = abi.encode(uint256(listing.snapshotCourtCostWei), tier);

        escrowState.raiseDispute(escrowId, msg.sender, uint96(totalCost));

        uint256 disputeID = arbitratorContract.createDispute(2, extraData);
        disputeToEscrow[disputeID] = escrowId;

        emit Dispute(arbitratorContract, disputeID, escrow.itemIdx, escrowId);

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
        emit Evidence(arbitratorContract, escrowId, msg.sender, evidenceURI);
    }

    function approveDelivery(uint256 escrowId, uint8 rating) external {
        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        Listing storage listing = listings[escrow.itemIdx];
        uint128 cap = _capWei(listing);
        escrowState.approveDelivery(escrowId, msg.sender, rating, cap);
        _unlockStake(escrowId);
    }

    function claimPassedDeadline(uint256 escrowId) external {
        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        Listing storage listing = listings[escrow.itemIdx];
        uint128 cap = _capWei(listing);
        escrowState.claimPassedDeadline(escrowId, cap);
        _unlockStake(escrowId);
    }

    /// @notice Settle the per-listing escrow counter. On the last in-flight
    ///         escrow of a Sold listing, refunds whatever survived `rule`'s
    ///         buyer-wins slash to the publisher's pendingWithdrawals (the
    ///         sold-out refund path per spec §3.1.6).
    function _unlockStake(uint256 escrowId) internal {
        EscrowLib.Escrow storage escrow = escrowState.escrows[escrowId];
        Listing storage listing = listings[escrow.itemIdx];

        if (listing.liveEscrowCount > 0) {
            listing.liveEscrowCount -= 1;
        }

        if (
            listing.status == ListingStatus.Sold &&
            listing.liveEscrowCount == 0 &&
            listing.stakedWei > 0
        ) {
            escrowState.pendingWithdrawals[listing.publisher] += listing.stakedWei;
            listing.stakedWei = 0;
        }
    }

    function rule(uint256 _disputeID, uint256 _ruling) external override {
        if (msg.sender != address(arbitratorContract)) revert CallerNotArbitrator();
        uint256 escrowId = disputeToEscrow[_disputeID];

        // Snapshot the listing fields up front; resolveDispute may flip the
        // escrow to AwaitingRetrial in which case we short-circuit before
        // touching stake / payouts.
        EscrowLib.Escrow memory escrowPre = escrowState.escrows[escrowId];
        Listing storage listing = listings[escrowPre.itemIdx];
        uint128 cap = _capWei(listing);

        (address buyer, ) = escrowState.resolveDispute(escrowId, msg.sender, _ruling, cap);

        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        if (escrow.status == EscrowLib.Status.AwaitingRetrial) {
            emit Ruling(arbitratorContract, _disputeID, _ruling);
            return;
        }

        uint256 courtCostWei = uint256(listing.snapshotCourtCostWei);
        uint256 deterrenceWei = uint256(listing.snapshotDeterrenceWei);

        (address[] memory majority, ) = IJurorCourt(address(arbitratorContract)).getJurorPayoutData(
            _disputeID
        );

        if (_ruling == 2) {
            // BUYER WINS (publisher loses) — game-theory.md §"Payouts".
            // Jurors receive snapshotCourtCostWei IN FULL regardless of
            // publisher stake. When the publisher is under-staked, the
            // buyer's pre-paid courtCost portion of buyerDisputeFee plugs the
            // gap — that gap is what the buyer "loses" on an under-staked
            // win per game-theory.md.
            uint256 fromStakeJurors = courtCostWei > uint256(listing.stakedWei)
                ? uint256(listing.stakedWei)
                : courtCostWei;
            uint256 buyerCourtCostGap = courtCostWei - fromStakeJurors;
            uint256 stakeLeftAfterJurors = uint256(listing.stakedWei) - fromStakeJurors;
            uint256 fromStakePlatform = stakeLeftAfterJurors > deterrenceWei
                ? deterrenceWei
                : stakeLeftAfterJurors;
            listing.stakedWei -= uint128(fromStakeJurors + fromStakePlatform);

            // Jurors paid the full courtCostWei (stake-funded + buyer-funded
            // gap). Per-juror split is computed from courtCostWei, not from
            // the stake-funded portion.
            if (majority.length > 0) {
                uint256 payoutPerJuror = courtCostWei / majority.length;
                for (uint i = 0; i < majority.length; i++) {
                    escrowState.pendingWithdrawals[majority[i]] += payoutPerJuror;
                }
            } else {
                escrowState.feeStoreBalanceWei += courtCostWei;
            }
            // Platform takes only what the publisher's stake covered beyond
            // jurors' make-whole. The buyer's deterrenceWei never routes to
            // the platform on buyer-wins (symmetry invariant in
            // game-theory.md).
            escrowState.feeStoreBalanceWei += fromStakePlatform;

            // Buyer refund = full deterrenceWei + (courtCostWei - gap).
            // Under-staked publishers shrink this refund by buyerCourtCostGap.
            uint256 buyerRefund = deterrenceWei + (courtCostWei - buyerCourtCostGap);
            escrowState.pendingWithdrawals[buyer] += buyerRefund;
        } else {
            // SELLER WINS (buyer loses) — game-theory.md §"Payouts".
            // listing.stakedWei untouched. Buyer's buyerDisputeFee is
            // forfeit, split: courtCostWei to jurors, deterrenceWei to
            // platform. No party-to-party transfer.
            if (majority.length > 0) {
                uint256 payoutPerJuror = courtCostWei / majority.length;
                for (uint i = 0; i < majority.length; i++) {
                    escrowState.pendingWithdrawals[majority[i]] += payoutPerJuror;
                }
            } else {
                escrowState.feeStoreBalanceWei += courtCostWei;
            }
            escrowState.feeStoreBalanceWei += deterrenceWei;
        }

        _unlockStake(escrowId);

        emit Ruling(arbitratorContract, _disputeID, _ruling);
    }

    function triggerDefaultFinalization(uint256 escrowId) external {
        EscrowLib.Escrow memory escrowPre = escrowState.escrows[escrowId];
        Listing storage listing = listings[escrowPre.itemIdx];
        uint128 cap = _capWei(listing);

        escrowState.forceFinalize(escrowId, cap);

        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];

        // Buyer abandoned the dispute (retrial / tie-appeal window expired
        // with no further action) → entire buyerDisputeFee flows to platform.
        // listing.stakedWei untouched. See game-theory.md.
        escrowState.feeStoreBalanceWei += uint256(escrow.buyerDisputeFee);

        _unlockStake(escrowId);
        emit Ruling(arbitratorContract, 0, 1);
    }

    function getTrustValue(uint64 listingIdx) public view returns (uint256) {
        Listing memory listing = listings[listingIdx];
        address publisher = listing.publisher;

        uint256 courtCostWei = uint256(listing.snapshotCourtCostWei);
        uint256 deterrenceWei = uint256(listing.snapshotDeterrenceWei);

        // Per-listing stake (no publisher-wide pool).
        uint256 stS = uint256(listing.stakedWei);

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

        uint256 liquidGuarantee;
        if (courtCostWei == 0) {
            liquidGuarantee = 10000;
        } else {
            liquidGuarantee = (stS * 10000) / courtCostWei;
            if (liquidGuarantee > 10000) liquidGuarantee = 10000;
        }

        uint256 totalTarget = courtCostWei + deterrenceWei;
        uint256 honestyGuarantee;
        if (totalTarget == 0) {
            honestyGuarantee = 10000;
        } else {
            honestyGuarantee = ((stS + rn) * 10000) / totalTarget;
            if (honestyGuarantee > 10000) honestyGuarantee = 10000;
        }

        return (liquidGuarantee / 2) + (honestyGuarantee / 2);
    }

    function withdrawFromEscrow() external nonReentrant {
        uint256 amountToWithdraw = escrowState.processWithdrawal(msg.sender);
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
                block.number > boughtAtBlock + 4) ||
            (listing.releaseStrategy == ReleaseStrategy.HardFinality &&
                block.number > boughtAtBlock + 64)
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
}
