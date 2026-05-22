// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {FHE, euint128, externalEuint128} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {DoublyLinkedListingsLib} from "./DoublyLinkedListingsLib.sol";
import {EscrowLib} from "./EscrowLib.sol";
import {IArbitrable} from "./IArbitrable.sol";
import {IArbitrator} from "./IArbitrator.sol";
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
    // Listing also needs links to its public and private counterparts (arweave ids)
    struct Listing {
        bytes32 title;                    // Slot 0: 32 bytes

        euint128 keyCt;                   // Slot 1: 32 bytes

        address publisher;                // Slot 2: 20
        bool exists;                      // Slot 2: + 1
        NumCopiesCategory copies;         // Slot 2: + 1
        uint64 numCopies;                 // Slot 2: + 8
        ReleaseStrategy releaseStrategy;  // Slot 2: + 1
        ListingStatus status;             // Slot 2: + 1 = 32 bytes

        uint64 blockTimestampWhenPosted;  // Slot 3: 8
        uint64 priceCentsUSD;             // Slot 3: + 8
        bytes12 iv;                       // Slot 3: + 12 = 28 bytes (M4: AES-GCM IV)

        // Slot 4: full 32-byte content commitment to the off-chain ANS-104
        // bundle (manifest data-item signature hash). Binds the on-chain
        // listing to a specific Arweave bundle.
        bytes32 manifestId;
    }

    Listing[] public listings;

    uint16 private constant PERCENT_FEE_2_DECIMALS = 1_00;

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

    // Stake management
    mapping(address publisher => uint256) public publisherStake;
    mapping(address publisher => uint256) public publisherLockedStake;
    mapping(uint256 escrowId => uint256) public escrowLockedStake;

    uint256 private constant ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000;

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

    function depositStake() external payable {
        publisherStake[msg.sender] += msg.value;
    }

    function withdrawStake(uint256 amount) external nonReentrant {
        // Must leave locked stake intact for active escrows
        uint256 availableStake = publisherStake[msg.sender] - publisherLockedStake[msg.sender];
        if (availableStake < amount) revert InsufficientFunds();

        publisherStake[msg.sender] -= amount;
        (bool success, ) = msg.sender.call{value: amount}("");
        if (!success) revert PaymentFailed();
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

        // NOTE:
        // I think there's an oversight in how the publisher stake is calculated.
        // Since it is calculated at the moment of publishing, its USD value drifts with time as Ethereum's price changes.
        // So the courtCostWei locks the $5 which might become $2 when the purchase happens. Due to this, lets change it to add a small amount of Eth as the base court cost, like 0.0005 Eth (= $1 at $2000 / Eth; seems reasonable).
        //
        // Also, examine all the places (even not yet implemented) where staking or money locking happens in such a way that Ethereum's volatility can change the value at time of purchase or execution. So find other places that have pay now - get later situation. Caution needs to be exercised in such situations.
        uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);
        uint256 courtCostWei = (5_00 + (uint256(priceCentsUSD) * 3) / 100) * weiPerCent;
        uint256 deterrenceWei = ((uint256(priceCentsUSD) * 10) / 100) * weiPerCent;
        uint256 requiredStake = courtCostWei + deterrenceWei;

        if (msg.value > 0) {
            publisherStake[wallet] += msg.value;
        }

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
                manifestId: manifestId
            })
        );

        uint64 pubIdx = publisherToIdx[wallet];
        publishers[pubIdx].listingsIdxs.push(listingIdx);
        // NOTE: Perhaps there needs to be an additional linked listing for listings that don't fully cover the court cost (stake is less than court cost) so that cheap mass-creation of unstacked listing can't flood / spam the feed.
        linkedListings.appendToUnsold(listingIdx);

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

    function buyListing(uint64 listingIdx) external payable nonReentrant {
        if (buyerToBlockNumberAtSale[listingIdx][msg.sender] != 0) revert SenderAlreadyBoughtIt();

        Listing memory listing = listings[listingIdx];
        if (listing.status != ListingStatus.Active) revert ListingIsSoldOut();

        if (msg.sender == listing.publisher) {
            listing.status = ListingStatus.Delisted;
            linkedListings.moveToDelisted(listingIdx);
            listings[listingIdx] = listing;

            if (msg.value > 0) {
                (bool refunded, ) = msg.sender.call{value: msg.value}("");
                if (!refunded) revert PaymentFailed();
            }
            return;
        }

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

        listings[listingIdx] = listing;

        if (listing.releaseStrategy == ReleaseStrategy.SoftFinality) {
            FHE.allow(listing.keyCt, msg.sender);
            listingReleasedTo[listingIdx][msg.sender] = true;
        }

        uint256 feeCentsUSD =
            (uint80(listing.priceCentsUSD) * uint80(PERCENT_FEE_2_DECIMALS) + 9_999) / 10_000;
        feeCentsUSD = feeCentsUSD > 10_00 ? 10_00 : feeCentsUSD;
        uint256 feeWei = feeCentsUSD * weiPerCent;

        uint96 weiToEscrow = uint96(costWei - feeWei);

        uint256 escrowId = escrowState.createEscrow(
            msg.sender,
            listing.publisher,
            address(arbitratorContract),
            listingIdx,
            weiToEscrow,
            uint96(feeWei),
            1 days + 1 minutes
        );

        // SNAPSHOT AND LOCK STAKE FOR DISPUTE
        uint256 courtCostWei = (5_00 + (uint256(listing.priceCentsUSD) * 3) / 100) * weiPerCent;
        uint256 deterrenceWei = ((uint256(listing.priceCentsUSD) * 10) / 100) * weiPerCent;
        uint256 totalSlashWei = courtCostWei + deterrenceWei;

        uint256 availableStake =
            publisherStake[listing.publisher] - publisherLockedStake[listing.publisher];
        uint256 toLock = availableStake < totalSlashWei ? availableStake : totalSlashWei;

        escrowLockedStake[escrowId] = toLock;
        publisherLockedStake[listing.publisher] += toLock;

        uint256 excess = msg.value - costWei;
        if (excess > 0) {
            (bool refunded, ) = msg.sender.call{value: excess}("");
            if (!refunded) revert PaymentFailed();
        }
    }

    function raiseDispute(uint256 escrowId) external payable {
        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        Listing memory listing = listings[escrow.itemIdx];

        bytes memory extraData = abi.encode(uint256(listing.priceCentsUSD));
        uint256 courtCost = arbitratorContract.arbitrationCost(extraData);

        uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);
        uint256 deterrencePenalty = ((uint256(listing.priceCentsUSD) * 3) / 100) * weiPerCent;
        uint256 totalCost = courtCost + deterrencePenalty;

        if (msg.value < totalCost) revert InsufficientFunds();

        // Using natively determined extraData avoids price spoofing attacks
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
        escrowState.approveDelivery(escrowId, msg.sender, rating);
        _unlockStake(escrowId);
    }

    function claimPassedDeadline(uint256 escrowId) external {
        escrowState.claimPassedDeadline(escrowId);
        _unlockStake(escrowId);
    }

    function _unlockStake(uint256 escrowId) internal {
        uint256 locked = escrowLockedStake[escrowId];
        if (locked > 0) {
            address seller = escrowState.escrows[escrowId].seller;
            publisherLockedStake[seller] -= locked;
            escrowLockedStake[escrowId] = 0;
        }
    }

    function rule(uint256 _disputeID, uint256 _ruling) external override {
        if (msg.sender != address(arbitratorContract)) revert CallerNotArbitrator();
        uint256 escrowId = disputeToEscrow[_disputeID];

        (address buyer, address seller) = escrowState.resolveDispute(escrowId, msg.sender, _ruling);

        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        if (escrow.status == EscrowLib.Status.AwaitingRetrial) {
            emit Ruling(arbitratorContract, _disputeID, _ruling);
            return;
        }

        Listing memory listing = listings[escrow.itemIdx];
        uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);
        uint256 courtCostWei = (5_00 + (uint256(listing.priceCentsUSD) * 3) / 100) * weiPerCent;

        // Retrieve jurors
        (address[] memory majority, ) = IJurorCourt(address(arbitratorContract)).getJurorPayoutData(
            _disputeID
        );

        // Payout jurors from the buyerDisputeFee / courtCost
        if (majority.length > 0) {
            uint256 payoutPerJuror = courtCostWei / majority.length;
            for (uint i = 0; i < majority.length; i++) {
                escrowState.pendingWithdrawals[majority[i]] += payoutPerJuror;
            }
        } else {
            // No majority? Refund to system fee balance
            escrowState.feeStoreBalanceWei += courtCostWei;
        }

        uint256 deterrenceWeiBuyerPaid = escrow.buyerDisputeFee - courtCostWei;
        uint256 locked = escrowLockedStake[escrowId]; // seller's staked amount

        if (_ruling == 2) {
            // Buyer won
            if (locked > 0) {
                // Free it up internally and slash it
                publisherLockedStake[seller] -= locked;
                publisherStake[seller] -= locked;
                escrowLockedStake[escrowId] = 0;

                // Credit slashed amount to buyer
                escrowState.pendingWithdrawals[buyer] += locked;
            }
            // Refund buyer their dispute fee
            escrowState.pendingWithdrawals[buyer] += escrow.buyerDisputeFee;
        } else {
            // Seller won
            // Free seller's stake
            _unlockStake(escrowId);

            // Seller also gets the buyer's deterrence penalty
            escrowState.pendingWithdrawals[seller] += deterrenceWeiBuyerPaid;
        }

        emit Ruling(arbitratorContract, _disputeID, _ruling);
    }

    function triggerDefaultFinalization(uint256 escrowId) external {
        (, address seller) = escrowState.forceFinalize(escrowId);

        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        Listing memory listing = listings[escrow.itemIdx];
        uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);
        uint256 courtCostWei = (5_00 + (uint256(listing.priceCentsUSD) * 3) / 100) * weiPerCent;

        uint256 deterrenceWeiBuyerPaid = escrow.buyerDisputeFee - courtCostWei;

        _unlockStake(escrowId);
        escrowState.pendingWithdrawals[seller] += deterrenceWeiBuyerPaid;

        // Optionally slash non-participating jurors here... (Skipped for simplicity, fee goes to system)
        escrowState.feeStoreBalanceWei += courtCostWei;

        emit Ruling(arbitratorContract, 0, 1);
    }

    function getTrustValue(uint64 listingIdx) public view returns (uint256) {
        Listing memory listing = listings[listingIdx];
        address publisher = listing.publisher;

        uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);

        uint256 priceCentsUSD = listing.priceCentsUSD;
        uint256 courtCostWei = (5_00 + (priceCentsUSD * 3) / 100) * weiPerCent;
        uint256 deterrenceWei = ((priceCentsUSD * 10) / 100) * weiPerCent;

        // Use available, un-engaged stake exclusively
        uint256 stS = publisherStake[publisher] - publisherLockedStake[publisher];

        uint256 feesPaid = escrowState.publisherFeesPaid[publisher];
        uint256 feesLost = escrowState.publisherFeesLost[publisher];

        uint256 rn = 0;
        if (feesPaid > 10 * feesLost) {
            rn = feesPaid - 10 * feesLost;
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
    /// @param nodeIdxStart The starting node index (typically a sentinel: 0 unsold, 1 sold, 2 delisted).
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
            for (uint16 i = 0; i < cnt && currNode.prev > 2; ++i) {
                uint64 li = DoublyLinkedListingsLib.getListingIdxFromNodeIdx(currNode.prev);
                tempRes[actualCount] = listings[li];
                tempIdxs[actualCount] = li;
                currNode = linkedListings.nodes[currNode.prev];
                actualCount++;
            }
        } else {
            for (uint16 i = 0; i < cnt && currNode.next > 2; ++i) {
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
