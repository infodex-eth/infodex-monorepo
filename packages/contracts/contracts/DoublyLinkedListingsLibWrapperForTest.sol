// SPDX-License-Identifier: BSD-3-Clause-Clear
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
}
