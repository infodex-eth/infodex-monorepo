// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {DoublyLinkedListingsLib} from "./DoublyLinkedListingsLib.sol";

contract MockDoublyLinkedListings {
    using DoublyLinkedListingsLib for DoublyLinkedListingsLib.List;

    // Placed first so it occupies Slot 0 (keeps your test's storage logic working)
    DoublyLinkedListingsLib.List private list;

    constructor() {
        list.initialize();
    }

    function appendNode(uint64 listingIdx) external {
        list.appendToUnsold(listingIdx);
    }

    function appendUnderStakedNode(uint64 listingIdx) external {
        list.appendToUnderStaked(listingIdx);
    }

    function removeNode(uint64 listingIdx) external {
        list.moveToSold(listingIdx);
    }

    function delistNode(uint64 listingIdx) external {
        list.moveToDelisted(listingIdx);
    }

    function promoteNode(uint64 listingIdx) external {
        list.moveToFullyStaked(listingIdx);
    }

    function demoteNode(uint64 listingIdx) external {
        list.moveToUnderStaked(listingIdx);
    }

    // M24.6 (S3): expose the lib's `internal` per-sentinel length view so the
    // sentinelLengths-vs-cursor-walk invariant test can read it.
    function sentinelLength(uint8 listId) external view returns (uint64) {
        return list.sentinelLength(listId);
    }
}
