// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {DoublyLinkedListingsLib} from "./DoublyLinkedListingsLib.sol";

/// @title FHE gate for listings
/// @notice This contract guards listings and
///         releases them upon purchase.
contract ListingsGate is ReentrancyGuardTransient {
    /**
     * ._________________________________________
     * |                                        |
     * |                LISTING                 |
     * |________________________________________|
     */

    using DoublyLinkedListingsLib for DoublyLinkedListingsLib.List;

    DoublyLinkedListingsLib.List private linkedListings;

    /// @notice This fee is 10x, so the numerical value of a fee for
    ///         price Y is Y * percent10xFee / 1000.
    ///         This allows to have decimal percent precision.
    ///         1_00 = 1%
    uint16 private constant PERCENT_FEE_2_DECIMALS = 1_00;

    // Cardinality tag.
    enum ListingCopies {
        One,
        N,
        Infinite
    }

    /// @notice Represents a unique listing.
    /// @param idx Index in listings array.
    /// @param copies Cardinality tag. Either of {One, N, Infinite}.
    ///               If N, then the exact number is specified by
    ///               numCopies param.
    struct Listing {
        bytes32 title; //           slot 0: 32 bytes
        address publisher; //       slot 1: 20 bytes
        bool sold; //                   + 1 byte
        ListingCopies copies; //        + 1 byte
        uint64 numCopies; //            + 8 bytes = 30 bytes
        uint64 priceCentsUSD; //    slot 2: 8 bytes
    }

    // Array that stores all listings.
    Listing[] public listings;

    /**
     * ._________________________________________
     * |                                        |
     * |                PUBLISHER               |
     * |________________________________________|
     */
    // Represents a unique publisher.
    struct Publisher {
        address selfAddress;
        uint64[] listingsIdxs;
    }

    // Array that stores all publishers.
    Publisher[] private publishers;

    // Maps publisher address to its index in publishers array.
    mapping(address publisherAddress => uint64 publisherIdx)
        private publisherToIdx;

    /**
     * ._________________________________________
     * |                                        |
     * |            BUSINESS LOGIC              |
     * |________________________________________|
     */

    /// Assume this eth price in USD for development.
    ///
    /// NOTE: In prod needs to be fetched from oracle.
    uint256 private constant ETH_PRICE_IN_USD_8_DECIMALS =
        2000_00000000;

    /// @notice Set dummy publishers[0] for existace checking.
    ///     And publishers[1] to admin (msg.sender).
    constructor() {
        linkedListings.initialize();

        // Zero's publisher is reserved for existence checking.
        publishers.push(
            Publisher({
                selfAddress: address(0),
                listingsIdxs: new uint64[](0)
            })
        );

        // Init admin to be the sender
        publishers.push(
            Publisher({
                selfAddress: msg.sender,
                listingsIdxs: new uint64[](0)
            })
        );
        publisherToIdx[msg.sender] = 1;
    }

    error NotAPublisher();

    function getSelfPublisher()
        public
        view
        returns (Publisher memory)
    {
        uint64 idx = publisherToIdx[msg.sender];
        if (idx == 0) {
            revert NotAPublisher();
        }
        return publishers[idx];
    }

    error AlreadyAPublisher();

    function addSelfPublisher() public {
        if (publisherToIdx[msg.sender] != 0) {
            revert AlreadyAPublisher();
        }

        uint64 idx = uint64(publishers.length);
        publishers.push(
            Publisher({
                selfAddress: msg.sender,
                listingsIdxs: new uint64[](0)
            })
        );
        publisherToIdx[msg.sender] = idx;
    }

    //event ListingPosted(
    //    address indexed publisher,
    //    uint64 indexed listingIdx,
    //    bool indexed sold,
    //    uint64 priceCentsUSD
    //);

    error InsufficientFunds(uint256 shortOfWei);
    error PaymentFailed();

    function createListing(
        bytes32 title,
        uint64 priceCentsUSD,
        ListingCopies copies,
        uint64 numCopies
    ) external payable nonReentrant {
        // Check they have enough to cover the fee
        uint256 weiPerCent = 1e24 /
            uint256(ETH_PRICE_IN_USD_8_DECIMALS);
        uint256 feeCentsUSD = (uint80(priceCentsUSD) *
            uint80(PERCENT_FEE_2_DECIMALS) +
            9_999) / 10_000;
        uint256 feeWei = feeCentsUSD * weiPerCent;

        if (msg.value < feeWei) {
            revert InsufficientFunds(feeWei);
        }

        // If sender is not a publisher yet, add them
        if (publisherToIdx[msg.sender] == 0) {
            addSelfPublisher();
        }
        uint64 pubIdx = publisherToIdx[msg.sender];

        // Add listing
        uint64 listingIdx = uint64(listings.length);
        listings.push(
            Listing({
                title: title,
                publisher: msg.sender,
                copies: copies,
                sold: false,
                priceCentsUSD: priceCentsUSD,
                numCopies: numCopies
            })
        );

        // Add this listingIdx to publisher's listings array
        publishers[pubIdx].listingsIdxs.push(listingIdx);

        linkedListings.appendToUnsold(listingIdx);

        // Refund excess (interactions last)
        uint256 excess = msg.value - feeWei;
        if (excess > 0) {
            (bool refunded, ) = msg.sender.call{value: excess}("");
            if (!refunded) {
                revert PaymentFailed();
            }
        }
    }

    function purchaseListing(
        uint64 listingIdx
    ) external payable nonReentrant {
        Listing memory listing = listings[listingIdx];

        // Check they have enough for this purchase
        uint256 weiPerCent = 1e24 /
            uint256(ETH_PRICE_IN_USD_8_DECIMALS);
        uint256 costWei = uint256(listing.priceCentsUSD) *
            weiPerCent;

        if (msg.value < costWei) {
            revert InsufficientFunds(costWei);
        }

        // Move listing to sold list.
        linkedListings.moveToSold(listingIdx);

        // Refund excess (interactions last)
        uint256 excess = msg.value - costWei;
        if (excess > 0) {
            (bool refunded, ) = msg.sender.call{value: excess}("");
            if (!refunded) {
                revert PaymentFailed();
            }
        }
    }
}
