// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

library DoublyLinkedListingsLib {
    // prettier-ignore
    struct ListingNode {
        uint64 next;     // Slot 0: 8
        uint64 prev;     // Slot 0: + 8
        bool isInserted; // Slot 0: + 1
        uint8 listId;    // Slot 0: + 1 = 18 bytes (0: unsold, 1: sold, 2: delisted, 3: under-staked active)
    }

    struct List {
        mapping(uint64 => ListingNode) nodes;
    }

    uint64 internal constant SENTINEL_UNSOLD_IDX = 0;
    uint64 internal constant SENTINEL_SOLD_IDX = 1;
    uint64 internal constant SENTINEL_DELISTED_IDX = 2;
    // SR3 (STAKE_REDESIGN_SPEC.md §3.4): holds listings whose stakedWei <
    // snapshotCourtCostWei + snapshotDeterrenceWei. Buyers paginating the
    // default feed (sentinel 0) never see them; the gate's `topUpStake`
    // promotes them to sentinel 0 once the threshold is crossed.
    uint64 internal constant SENTINEL_UNDERSTAKED_IDX = 3;

    error ListingNodeIdxOOB();
    error ListingNodeAlreadyExists();
    error ListingNodeHasntBeenInserted();
    error ListingNodeWrongList();

    function getListingIdxFromNodeIdx(uint64 nodeIdx) internal pure returns (uint64) {
        if (nodeIdx < 4) {
            revert ListingNodeIdxOOB();
        }
        return nodeIdx - 4;
    }

    function getNodeFromListingIdx(
        List storage self,
        uint64 listingIdx
    ) internal view returns (ListingNode memory) {
        return self.nodes[listingIdx + 4];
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

        // Assign under-staked sentinel node (SR3)
        self.nodes[SENTINEL_UNDERSTAKED_IDX] = ListingNode({
            next: SENTINEL_UNDERSTAKED_IDX,
            prev: SENTINEL_UNDERSTAKED_IDX,
            isInserted: true,
            listId: 3
        });
    }

    /// @notice Add a given listing node to the unsold list.
    function appendToUnsold(List storage self, uint64 listingIdx) internal {
        uint64 nodeIdx;

        // listingIdx + 4 won't overflow uint64
        unchecked {
            nodeIdx = listingIdx + 4;
        }

        // Make sure it hasn't already been added
        if (self.nodes[nodeIdx].isInserted) {
            revert ListingNodeAlreadyExists();
        }

        // Add new listing node
        uint64 tailIdx = self.nodes[SENTINEL_UNSOLD_IDX].prev;

        self.nodes[nodeIdx] = ListingNode({
            next: SENTINEL_UNSOLD_IDX,
            prev: tailIdx,
            isInserted: true,
            listId: 0
        });

        // Update sentinel and previous tail
        self.nodes[SENTINEL_UNSOLD_IDX].prev = nodeIdx;
        self.nodes[tailIdx].next = nodeIdx;
    }

    /// @notice Add a given listing node to the under-staked list (SR3,
    ///         spec §3.4). Routed to by `FHEListingsGate.createListing` when
    ///         the publisher's stake is below the perfect-trust threshold.
    function appendToUnderStaked(List storage self, uint64 listingIdx) internal {
        uint64 nodeIdx;

        unchecked {
            nodeIdx = listingIdx + 4;
        }

        if (self.nodes[nodeIdx].isInserted) {
            revert ListingNodeAlreadyExists();
        }

        uint64 tailIdx = self.nodes[SENTINEL_UNDERSTAKED_IDX].prev;

        self.nodes[nodeIdx] = ListingNode({
            next: SENTINEL_UNDERSTAKED_IDX,
            prev: tailIdx,
            isInserted: true,
            listId: 3
        });

        self.nodes[SENTINEL_UNDERSTAKED_IDX].prev = nodeIdx;
        self.nodes[tailIdx].next = nodeIdx;
    }

    /// @notice Move a given listing to the sold list. Accepts source list 0
    ///         (unsold) or 3 (under-staked) — both represent Active listings
    ///         that can be purchased.
    function moveToSold(List storage self, uint64 listingIdx) internal {
        uint64 nodeIdx;

        unchecked {
            nodeIdx = listingIdx + 4;
        }

        ListingNode memory nodeToBeRemoved = self.nodes[nodeIdx];

        // Prevent double removal
        if (!nodeToBeRemoved.isInserted) {
            revert ListingNodeHasntBeenInserted();
        }
        if (nodeToBeRemoved.listId != 0 && nodeToBeRemoved.listId != 3) {
            revert ListingNodeWrongList();
        }

        // Remove from current list (unsold or under-staked)
        self.nodes[nodeToBeRemoved.prev].next = nodeToBeRemoved.next;
        self.nodes[nodeToBeRemoved.next].prev = nodeToBeRemoved.prev;

        uint64 soldTailIdx = self.nodes[SENTINEL_SOLD_IDX].prev;

        // Update node in memory
        nodeToBeRemoved.listId = 1;
        nodeToBeRemoved.prev = soldTailIdx;
        nodeToBeRemoved.next = SENTINEL_SOLD_IDX;

        // Write back to storage
        self.nodes[nodeIdx] = nodeToBeRemoved;

        // Update sold list pointers
        self.nodes[soldTailIdx].next = nodeIdx;
        self.nodes[SENTINEL_SOLD_IDX].prev = nodeIdx;
    }

    /// @notice Move a given listing to the delisted list. Accepts source list
    ///         0 (unsold) or 3 (under-staked) — both represent Active listings
    ///         that can be delisted by their publisher.
    function moveToDelisted(List storage self, uint64 listingIdx) internal {
        uint64 nodeIdx;

        unchecked {
            nodeIdx = listingIdx + 4;
        }

        ListingNode memory nodeToBeRemoved = self.nodes[nodeIdx];

        // Prevent double removal
        if (!nodeToBeRemoved.isInserted) {
            revert ListingNodeHasntBeenInserted();
        }
        if (nodeToBeRemoved.listId != 0 && nodeToBeRemoved.listId != 3) {
            revert ListingNodeWrongList();
        }

        // Remove from current list (unsold or under-staked)
        self.nodes[nodeToBeRemoved.prev].next = nodeToBeRemoved.next;
        self.nodes[nodeToBeRemoved.next].prev = nodeToBeRemoved.prev;

        uint64 delistedTailIdx = self.nodes[SENTINEL_DELISTED_IDX].prev;

        // Update node in memory
        nodeToBeRemoved.listId = 2;
        nodeToBeRemoved.prev = delistedTailIdx;
        nodeToBeRemoved.next = SENTINEL_DELISTED_IDX;

        // Write back to storage
        self.nodes[nodeIdx] = nodeToBeRemoved;

        // Update delisted list pointers
        self.nodes[delistedTailIdx].next = nodeIdx;
        self.nodes[SENTINEL_DELISTED_IDX].prev = nodeIdx;
    }

    /// @notice Promote an under-staked listing back to the main unsold feed
    ///         (SR3, spec §3.4). Called by `FHEListingsGate.topUpStake` when
    ///         a top-up raises `stakedWei` above the perfect-trust threshold.
    function moveToFullyStaked(List storage self, uint64 listingIdx) internal {
        uint64 nodeIdx;

        unchecked {
            nodeIdx = listingIdx + 4;
        }

        ListingNode memory nodeToBeRemoved = self.nodes[nodeIdx];

        if (!nodeToBeRemoved.isInserted) {
            revert ListingNodeHasntBeenInserted();
        }
        if (nodeToBeRemoved.listId != 3) {
            revert ListingNodeWrongList();
        }

        // Remove from under-staked list
        self.nodes[nodeToBeRemoved.prev].next = nodeToBeRemoved.next;
        self.nodes[nodeToBeRemoved.next].prev = nodeToBeRemoved.prev;

        uint64 unsoldTailIdx = self.nodes[SENTINEL_UNSOLD_IDX].prev;

        nodeToBeRemoved.listId = 0;
        nodeToBeRemoved.prev = unsoldTailIdx;
        nodeToBeRemoved.next = SENTINEL_UNSOLD_IDX;

        self.nodes[nodeIdx] = nodeToBeRemoved;

        self.nodes[unsoldTailIdx].next = nodeIdx;
        self.nodes[SENTINEL_UNSOLD_IDX].prev = nodeIdx;
    }
}
