// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

library DoublyLinkedListingsLib {
    // prettier-ignore
    struct ListingNode {
        uint64 next;     // Slot 0: 8
        uint64 prev;     // Slot 0: + 8
        bool isInserted; // Slot 0: + 1
        uint8 listId;    // Slot 0: + 1 = 18 bytes (0: unsold, 1: sold, 2: delisted)
    }

    struct List {
        mapping(uint64 => ListingNode) nodes;
    }

    uint64 internal constant SENTINEL_UNSOLD_IDX = 0;
    uint64 internal constant SENTINEL_SOLD_IDX = 1;
    uint64 internal constant SENTINEL_DELISTED_IDX = 2;

    error ListingNodeIdxOOB();
    error ListingNodeAlreadyExists();
    error ListingNodeHasntBeenInserted();
    error ListingNodeWrongList();

    function getListingIdxFromNodeIdx(uint64 nodeIdx) internal pure returns (uint64) {
        if (nodeIdx < 3) {
            revert ListingNodeIdxOOB();
        }
        return nodeIdx - 3;
    }

    function getNodeFromListingIdx(
        List storage self,
        uint64 listingIdx
    ) internal view returns (ListingNode memory) {
        return self.nodes[listingIdx + 3];
    }

    /// @notice Initializes the linked list. Must be called before appending/removing.
    function initialize(List storage self) internal {
        // Assign unsold sentinel node
        self.nodes[SENTINEL_UNSOLD_IDX] = ListingNode({
            next: SENTINEL_UNSOLD_IDX,
            prev: SENTINEL_UNSOLD_IDX,
            isInserted: true,
            listId: 0
        });

        // Assign sold sentinel node
        self.nodes[SENTINEL_SOLD_IDX] = ListingNode({
            next: SENTINEL_SOLD_IDX,
            prev: SENTINEL_SOLD_IDX,
            isInserted: true,
            listId: 1
        });

        // Assign delisted sentinel node
        self.nodes[SENTINEL_DELISTED_IDX] = ListingNode({
            next: SENTINEL_DELISTED_IDX,
            prev: SENTINEL_DELISTED_IDX,
            isInserted: true,
            listId: 2
        });
    }

    /// @notice Add a given listing node to the unsold list.
    function appendToUnsold(List storage self, uint64 listingIdx) internal {
        uint64 listingIdxPlusThree;

        // listingIdx + 3 won't overflow uint64
        unchecked {
            listingIdxPlusThree = listingIdx + 3;
        }

        // Make sure it hasn't already been added
        if (self.nodes[listingIdxPlusThree].isInserted) {
            revert ListingNodeAlreadyExists();
        }

        // Add new listing node
        uint64 tailIdx = self.nodes[SENTINEL_UNSOLD_IDX].prev;

        self.nodes[listingIdxPlusThree] = ListingNode({
            next: SENTINEL_UNSOLD_IDX,
            prev: tailIdx,
            isInserted: true,
            listId: 0
        });

        // Update sentinel and previous tail
        self.nodes[SENTINEL_UNSOLD_IDX].prev = listingIdxPlusThree;
        self.nodes[tailIdx].next = listingIdxPlusThree;
    }

    /// @notice Move a given listing to the sold list.
    function moveToSold(List storage self, uint64 listingIdx) internal {
        uint64 listingIdxPlusThree;

        // listingIdx + 3 won't overflow uint64
        unchecked {
            listingIdxPlusThree = listingIdx + 3;
        }

        ListingNode memory nodeToBeRemoved = self.nodes[listingIdxPlusThree];

        // Prevent double removal
        if (!nodeToBeRemoved.isInserted) {
            revert ListingNodeHasntBeenInserted();
        }
        if (nodeToBeRemoved.listId != 0) {
            revert ListingNodeWrongList();
        }

        // Remove from unsold list
        self.nodes[nodeToBeRemoved.prev].next = nodeToBeRemoved.next;
        self.nodes[nodeToBeRemoved.next].prev = nodeToBeRemoved.prev;

        uint64 soldTailIdx = self.nodes[SENTINEL_SOLD_IDX].prev;

        // Update node in memory
        nodeToBeRemoved.listId = 1;
        nodeToBeRemoved.prev = soldTailIdx;
        nodeToBeRemoved.next = SENTINEL_SOLD_IDX;

        // Write back to storage
        self.nodes[listingIdxPlusThree] = nodeToBeRemoved;

        // Update sold list pointers
        self.nodes[soldTailIdx].next = listingIdxPlusThree;
        self.nodes[SENTINEL_SOLD_IDX].prev = listingIdxPlusThree;
    }

    /// @notice Move a given listing to the delisted list.
    function moveToDelisted(List storage self, uint64 listingIdx) internal {
        uint64 listingIdxPlusThree;

        // listingIdx + 3 won't overflow uint64
        unchecked {
            listingIdxPlusThree = listingIdx + 3;
        }

        ListingNode memory nodeToBeRemoved = self.nodes[listingIdxPlusThree];

        // Prevent double removal
        if (!nodeToBeRemoved.isInserted) {
            revert ListingNodeHasntBeenInserted();
        }
        if (nodeToBeRemoved.listId != 0) {
            revert ListingNodeWrongList();
        }

        // Remove from unsold list
        self.nodes[nodeToBeRemoved.prev].next = nodeToBeRemoved.next;
        self.nodes[nodeToBeRemoved.next].prev = nodeToBeRemoved.prev;

        uint64 delistedTailIdx = self.nodes[SENTINEL_DELISTED_IDX].prev;

        // Update node in memory
        nodeToBeRemoved.listId = 2;
        nodeToBeRemoved.prev = delistedTailIdx;
        nodeToBeRemoved.next = SENTINEL_DELISTED_IDX;

        // Write back to storage
        self.nodes[listingIdxPlusThree] = nodeToBeRemoved;

        // Update delisted list pointers
        self.nodes[delistedTailIdx].next = listingIdxPlusThree;
        self.nodes[SENTINEL_DELISTED_IDX].prev = listingIdxPlusThree;
    }
}
