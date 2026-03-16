// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

library DoublyLinkedListingsLib {
    // prettier-ignore
    struct ListingNode {
        uint64 next;     // Slot 0: 8
        uint64 prev;     // Slot 0: + 8
        bool isInserted; // Slot 0: + 1
        bool isSold;     // Slot 0: + 1 = 18 bytes
    }

    struct List {
        mapping(uint64 => ListingNode) nodes;
    }

    uint64 internal constant SENTINEL_UNSOLD_IDX = 0;
    uint64 internal constant SENTINEL_SOLD_IDX = 1;

    error ListingNodeIdxOOB();
    error ListingNodeAlreadyExists();
    error ListingNodeHasntBeenInserted();
    error ListingNodeAlreadySold();

    function getListingIdxFromNodeIdx(uint64 nodeIdx) internal pure returns (uint64) {
        if (nodeIdx < 2) {
            revert ListingNodeIdxOOB();
        }
        return nodeIdx - 2;
    }

    function getNodeFromListingIdx(
        List storage self,
        uint64 listingIdx
    ) internal view returns (ListingNode memory) {
        return self.nodes[listingIdx + 2];
    }

    /// @notice Initializes the linked list. Must be called before appending/removing.
    function initialize(List storage self) internal {
        // Assign unsold sentinel node
        self.nodes[SENTINEL_UNSOLD_IDX] = ListingNode({
            next: SENTINEL_UNSOLD_IDX,
            prev: SENTINEL_UNSOLD_IDX,
            isInserted: true,
            isSold: false
        });

        // Assign sold sentinel node
        self.nodes[SENTINEL_SOLD_IDX] = ListingNode({
            next: SENTINEL_SOLD_IDX,
            prev: SENTINEL_SOLD_IDX,
            isInserted: true,
            isSold: true
        });
    }

    /// @notice Add a given listing node to the unsold list.
    function appendToUnsold(List storage self, uint64 listingIdx) internal {
        uint64 listingIdxPlusTwo;

        // listingIdx + 2 won't overflow uint64
        unchecked {
            listingIdxPlusTwo = listingIdx + 2;
        }

        // Make sure it hasn't already been added
        if (self.nodes[listingIdxPlusTwo].isInserted) {
            revert ListingNodeAlreadyExists();
        }

        // Add new listing node
        uint64 tailIdx = self.nodes[SENTINEL_UNSOLD_IDX].prev;

        self.nodes[listingIdxPlusTwo] = ListingNode({
            next: SENTINEL_UNSOLD_IDX,
            prev: tailIdx,
            isInserted: true,
            isSold: false
        });

        // Update sentinel and previous tail
        self.nodes[SENTINEL_UNSOLD_IDX].prev = listingIdxPlusTwo;
        self.nodes[tailIdx].next = listingIdxPlusTwo;
    }

    /// @notice Move a given listing to the sold list.
    function moveToSold(List storage self, uint64 listingIdx) internal {
        uint64 listingIdxPlusTwo;

        // listingIdx + 2 won't overflow uint64
        unchecked {
            listingIdxPlusTwo = listingIdx + 2;
        }

        ListingNode memory nodeToBeRemoved = self.nodes[listingIdxPlusTwo];

        // Prevent double removal
        if (!nodeToBeRemoved.isInserted) {
            revert ListingNodeHasntBeenInserted();
        }
        if (nodeToBeRemoved.isSold) {
            revert ListingNodeAlreadySold();
        }

        // Remove from unsold list
        self.nodes[nodeToBeRemoved.prev].next = nodeToBeRemoved.next;
        self.nodes[nodeToBeRemoved.next].prev = nodeToBeRemoved.prev;

        uint64 soldTailIdx = self.nodes[SENTINEL_SOLD_IDX].prev;

        // Update node in memory
        nodeToBeRemoved.isSold = true;
        nodeToBeRemoved.prev = soldTailIdx;
        nodeToBeRemoved.next = SENTINEL_SOLD_IDX;

        // Write back to storage
        self.nodes[listingIdxPlusTwo] = nodeToBeRemoved;

        // Update sold list pointers
        self.nodes[soldTailIdx].next = listingIdxPlusTwo;
        self.nodes[SENTINEL_SOLD_IDX].prev = listingIdxPlusTwo;
    }
}
