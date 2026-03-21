// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {FHE, euint128, externalEuint128} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {DoublyLinkedListingsLib} from "./DoublyLinkedListingsLib.sol";
import {EscrowLib} from "./EscrowLib.sol";
import {IArbitrable} from "./IArbitrable.sol";
import {IArbitrator} from "./IArbitrator.sol";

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

    /// NOTE: Reasoning below is for optimistic L2s. It applies to L1 as well but without the sequencer variant.
    ///
    /// There's a time vs. security tradeoff.
    /// The release strategy depends on the value of the item.
    /// Higher value items require higher security mechanism, but it takes more time:
    ///
    /// Low value items (< $100): consider waiting for a confirmation from sequencer (soft finality).
    /// Wait time: < 1 sec
    ///
    /// Medium value items (< $1000): consider waiting until certain block depth on L1 (safe finality).
    /// Wait time: < 3 min
    ///
    /// High value items (> $1000): consider waiting for hard finality on L1.
    /// Wait time: ~15 min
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
    /// @notice Represents a unique listing.
    /// @param idx Index in listings array.
    /// @param copies Cardinality tag. Either of {One, N, Infinite}.
    ///               If N, then the exact number is specified by
    ///               numCopies param.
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
        uint64 priceCentsUSD;             // Slot 3: + 8 = 16 bytes
    }

    Listing[] public listings;

    /// @dev This is 100x the actual percentage (1% = 1_00).
    /// This representation allows for 2 decimals precision math on integers.
    uint16 private constant PERCENT_FEE_2_DECIMALS = 1_00;

    /// Returns 0 if they haven't bought it. Returns the block.number if they did.
    mapping(uint64 listingIdx => mapping(address buyer => uint64)) private buyerToBlockNumberAtSale;

    /// @dev Maps listing idx to a set of addresses that it was released to
    mapping(uint64 listingIdx => mapping(address buyer => bool)) private listingReleasedTo;

    /**
     * //////////////////////////////////////////
     *                 PUBLISHER
     * //////////////////////////////////////////
     */

    /// Represents a unique publisher.
    struct Publisher {
        address selfAddress;
        uint64[] listingsIdxs;
    }

    Publisher[] private publishers;

    /// Maps publisher address to its index in publishers array.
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
    mapping(address publisher => uint256) public publisherStake;

    /// Assume this eth price in USD for development.
    ///
    /// NOTE: In prod needs to be fetched from oracle.
    uint256 private constant ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000;

    /// @notice Set dummy publishers[0] for existace checking. And publishers[1] to admin (msg.sender).
    constructor() {
        linkedListings.initialize();

        // Zero's publisher is reserved for existence checking.
        publishers.push(Publisher({selfAddress: address(0), listingsIdxs: new uint64[](0)}));

        // Add sender as the first publisher
        publishers.push(Publisher({selfAddress: msg.sender, listingsIdxs: new uint64[](0)}));
        publisherToIdx[msg.sender] = 1;
    }

    error NotOg();

    modifier isOg() {
        require(publisherToIdx[msg.sender] == 1, NotOg());
        _;
    }

    error FeeBalanceIs0();

    function setArbitrator(address _arbitrator) external isOg {
        arbitratorContract = IArbitrator(_arbitrator);
    }

    function depositStake() external payable {
        publisherStake[msg.sender] += msg.value;
    }

    function withdrawStake(uint256 amount) external nonReentrant {
        require(publisherStake[msg.sender] >= amount, InsufficientFunds());
        publisherStake[msg.sender] -= amount;
        (bool success, ) = msg.sender.call{value: amount}("");
        require(success, PaymentFailed());
    }

    /// Allows og sender to withdraw
    function ogWithdraw() public nonReentrant isOg {
        require(escrowState.feeStoreBalanceWei > 0, FeeBalanceIs0());
        uint256 amount = escrowState.feeStoreBalanceWei;
        escrowState.feeStoreBalanceWei = 0;
        (bool refunded, ) = msg.sender.call{value: amount}("");
        require(refunded, PaymentFailed());
    }

    error NotAPublisher();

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

    error AlreadyAPublisher();

    function addSelfPublisher() public {
        if (publisherToIdx[msg.sender] != 0) {
            revert AlreadyAPublisher();
        }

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

    error BadNumberOfCopies(uint64 numCopies);
    error InsufficientFunds();
    error PaymentFailed();

    function createListing(
        bytes32 title,
        uint64 priceCentsUSD,
        NumCopiesCategory copies,
        ReleaseStrategy releaseStrategy,
        uint64 numCopies,
        externalEuint128 inputKeyCt,
        bytes calldata inputProof,
        string calldata metaEvidenceURI
    ) external nonReentrant {
        if (copies == NumCopiesCategory.N && (numCopies == 0 || numCopies > MAX_N_COPIES)) {
            revert BadNumberOfCopies(numCopies);
        }

        // Setup ACC
        euint128 keyCt = FHE.fromExternal(inputKeyCt, inputProof);

        FHE.allowThis(keyCt);

        // If sender is not a publisher yet, add them
        if (publisherToIdx[msg.sender] == 0) {
            addSelfPublisher();
        }

        numCopies = copies == NumCopiesCategory.Infinite
            ? 0
            : copies == NumCopiesCategory.One
                ? 1
                : numCopies;

        uint64 blockTimestampWhenPosted = uint64(block.timestamp);

        // Add listing
        uint64 listingIdx = uint64(listings.length);
        listings.push(
            Listing({
                title: title,
                publisher: msg.sender,
                keyCt: keyCt,
                copies: copies,
                numCopies: numCopies,
                releaseStrategy: releaseStrategy,
                priceCentsUSD: priceCentsUSD,
                status: ListingStatus.Active,
                exists: true,
                blockTimestampWhenPosted: blockTimestampWhenPosted
            })
        );

        // Add this listingIdx to publisher's listings array
        uint64 pubIdx = publisherToIdx[msg.sender];
        publishers[pubIdx].listingsIdxs.push(listingIdx);

        linkedListings.appendToUnsold(listingIdx);

        // Emit event for this listing post
        emit ListingPosted(
            msg.sender,
            listingIdx,
            releaseStrategy,
            priceCentsUSD,
            copies,
            numCopies,
            blockTimestampWhenPosted
        );

        emit MetaEvidence(listingIdx, metaEvidenceURI);
    }

    error SenderAlreadyBoughtIt();
    error ListingIsSoldOut();

    function buyListing(uint64 listingIdx) external payable nonReentrant {
        require(buyerToBlockNumberAtSale[listingIdx][msg.sender] == 0, SenderAlreadyBoughtIt());

        // Will be written back to storage at the end.
        Listing memory listing = listings[listingIdx];

        require(listing.status == ListingStatus.Active, ListingIsSoldOut());

        // Publisher unlisting logic
        if (msg.sender == listing.publisher) {
            listing.status = ListingStatus.Delisted;
            linkedListings.moveToDelisted(listingIdx);
            listings[listingIdx] = listing;

            // Refund any accidentally sent ETH
            if (msg.value > 0) {
                (bool refunded, ) = msg.sender.call{value: msg.value}("");
                require(refunded, PaymentFailed());
            }
            return;
        }

        uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);
        uint256 costWei = uint256(listing.priceCentsUSD) * weiPerCent;

        require(msg.value >= costWei, InsufficientFunds());

        // Add sender to buyers of this listing
        buyerToBlockNumberAtSale[listingIdx][msg.sender] = uint64(block.number);

        // Processing stategy depending on how many copies a listing has.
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
            // If there are infinite copies, then numCopies stores directly the number of copies sold so far.
            ++listing.numCopies;
        }

        // Write updated listing back to storage
        listings[listingIdx] = listing;

        // Perform key release for the buyer if item's release strategy is soft finality.
        if (listing.releaseStrategy == ReleaseStrategy.SoftFinality) {
            FHE.allow(listing.keyCt, msg.sender);
            listingReleasedTo[listingIdx][msg.sender] = true;
        }

        // Calculate the fee ($10 max)
        uint256 feeCentsUSD = (uint80(listing.priceCentsUSD) * uint80(PERCENT_FEE_2_DECIMALS) +
            9_999) / 10_000;
        feeCentsUSD = feeCentsUSD > 10_00 ? 10_00 : feeCentsUSD;
        uint256 feeWei = feeCentsUSD * weiPerCent;

        // Move to seller escrow
        uint96 weiToEscrow = uint96(costWei - feeWei);

        // Create resolution instance
        escrowState.createEscrow(
            msg.sender,
            listing.publisher,
            address(arbitratorContract),
            listingIdx,
            weiToEscrow,
            uint96(feeWei),
            1 days + 1 minutes // 1 minute safety buffer
        );

        // Refund excess (interactions last)
        uint256 excess = msg.value - costWei;
        if (excess > 0) {
            (bool refunded, ) = msg.sender.call{value: excess}("");
            require(refunded, PaymentFailed());
        }
    }

    function raiseDispute(uint256 escrowId, bytes calldata extraData) external payable {
        // First modify internal state to prevent reentrancy and validate caller
        escrowState.raiseDispute(escrowId, msg.sender);

        // Check fee
        uint256 cost = arbitratorContract.arbitrationCost(extraData);
        require(msg.value >= cost, InsufficientFunds());

        // We pass 2 choices (Seller Wins = 1, Buyer Wins = 2)
        uint256 disputeID = arbitratorContract.createDispute{value: cost}(2, extraData);
        disputeToEscrow[disputeID] = escrowId;

        // The listingIdx is used as _metaEvidenceID, escrowId as _evidenceGroupID
        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        emit Dispute(arbitratorContract, disputeID, escrow.itemIdx, escrowId);

        // Refund excess
        uint256 excess = msg.value - cost;
        if (excess > 0) {
            (bool refunded, ) = msg.sender.call{value: excess}("");
            require(refunded, PaymentFailed());
        }
    }

    function submitEvidence(uint256 escrowId, string calldata evidenceURI) external {
        EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
        // Ensure caller is buyer or seller
        require(msg.sender == escrow.buyer || msg.sender == escrow.seller, "Not a party");

        emit Evidence(arbitratorContract, escrowId, msg.sender, evidenceURI);
    }

    function approveDelivery(uint256 escrowId, uint8 rating) external {
        escrowState.approveDelivery(escrowId, msg.sender, rating);
    }

    function claimPassedDeadline(uint256 escrowId) external {
        escrowState.claimPassedDeadline(escrowId);
    }

    function rule(uint256 _disputeID, uint256 _ruling) external override {
        require(msg.sender == address(arbitratorContract), "Only Arbitrator");
        uint256 escrowId = disputeToEscrow[_disputeID];

        (address buyer, address seller) = escrowState.resolveDispute(escrowId, msg.sender, _ruling);

        // Implement slashing if buyer won (_ruling == 2)
        if (_ruling == 2) {
            EscrowLib.Escrow memory escrow = escrowState.escrows[escrowId];
            Listing memory listing = listings[escrow.itemIdx];

            // Calculate Court Cost (C_court) = $5 + 3% of listing price
            // And Deterrence Penalty (D_pen) = 10% of listing price
            uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);

            uint256 priceCentsUSD = listing.priceCentsUSD;
            uint256 courtCostCents = 5_00 + (priceCentsUSD * 3) / 100;
            uint256 deterrenceCents = (priceCentsUSD * 10) / 100;

            uint256 totalSlashCents = courtCostCents + deterrenceCents;
            uint256 totalSlashWei = totalSlashCents * weiPerCent;

            uint256 currentStake = publisherStake[seller];
            uint256 slashedAmount = currentStake < totalSlashWei ? currentStake : totalSlashWei;

            if (slashedAmount > 0) {
                publisherStake[seller] -= slashedAmount;
                // Credit slashed amount to buyer
                escrowState.pendingWithdrawals[buyer] += slashedAmount;
            }
        }

        emit Ruling(arbitratorContract, _disputeID, _ruling);
    }

    function getTrustValue(uint64 listingIdx) public view returns (uint256) {
        Listing memory listing = listings[listingIdx];
        address publisher = listing.publisher;

        uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);

        uint256 priceCentsUSD = listing.priceCentsUSD;
        uint256 courtCostWei = (5_00 + (priceCentsUSD * 3) / 100) * weiPerCent;
        uint256 deterrenceWei = ((priceCentsUSD * 10) / 100) * weiPerCent;

        uint256 stS = publisherStake[publisher];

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
        // 1. Checks & Effects (Handled securely by the library)
        uint256 amountToWithdraw = escrowState.processWithdrawal(msg.sender);

        // 2. Interaction
        (bool success, ) = msg.sender.call{value: amountToWithdraw}("");
        require(success, PaymentFailed());
    }

    function getEscrow(uint256 escrowId) external view returns (EscrowLib.Escrow memory) {
        return escrowState.escrows[escrowId];
    }

    function getPendingBalance(address user) external view returns (uint256) {
        return escrowState.pendingWithdrawals[user];
    }

    error SenderDidntBuyIt();
    error AlreadyReleased();
    error FinalityNotSatisfied();

    function allowBuyerToAccess(uint64 listingIdx) public {
        require(!listingReleasedTo[listingIdx][msg.sender], AlreadyReleased());

        uint64 boughtAtBlock = buyerToBlockNumberAtSale[listingIdx][msg.sender];
        require(boughtAtBlock != 0, SenderDidntBuyIt());

        Listing memory listing = listings[listingIdx];

        // Release is allowed by the strategy
        if (
            // SafeFinality satisfied
            (listing.releaseStrategy == ReleaseStrategy.SafeFinality &&
                block.number > boughtAtBlock + 4) ||
            // HardFinality satisfied
            (listing.releaseStrategy == ReleaseStrategy.HardFinality &&
                block.number > boughtAtBlock + 64)
        ) {
            FHE.allow(listing.keyCt, msg.sender);
            listingReleasedTo[listingIdx][msg.sender] = true;
        } else {
            revert FinalityNotSatisfied();
        }
    }

    uint16 private constant MAX_LISTINGS_IN_FETCH = 20;

    error CantFetchMoreListingsThan(uint16);

    /// @dev IMPORTANT: nodeIdxStart is the index into linked list, so indexes 0, 1 and 2 are sentinels.
    function getListings(
        uint64 nodeIdxStart,
        uint16 cnt,
        bool isSearchDirectionPast
    ) public view returns (Listing[] memory) {
        if (cnt == 0 || cnt > MAX_LISTINGS_IN_FETCH) {
            revert CantFetchMoreListingsThan(MAX_LISTINGS_IN_FETCH);
        }

        // Pick correct sentinel
        DoublyLinkedListingsLib.ListingNode memory currNode = linkedListings.nodes[nodeIdxStart];

        // Allocate max possible size
        Listing[] memory tempRes = new Listing[](cnt);
        uint16 actualCount = 0;

        if (isSearchDirectionPast) {
            for (uint16 i = 0; i < cnt && currNode.prev > 2; ++i) {
                tempRes[actualCount] = listings[
                    DoublyLinkedListingsLib.getListingIdxFromNodeIdx(currNode.prev)
                ];
                currNode = linkedListings.nodes[currNode.prev];
                actualCount++;
            }
        } else {
            for (uint16 i = 0; i < cnt && currNode.next > 2; ++i) {
                tempRes[actualCount] = listings[
                    DoublyLinkedListingsLib.getListingIdxFromNodeIdx(currNode.next)
                ];
                currNode = linkedListings.nodes[currNode.next];
                actualCount++;
            }
        }

        // Shrink array to exact size found to save RPC payload bandwidth
        Listing[] memory exactRes = new Listing[](actualCount);
        for (uint16 i = 0; i < actualCount; ++i) {
            exactRes[i] = tempRes[i];
        }

        return exactRes;
    }
}
