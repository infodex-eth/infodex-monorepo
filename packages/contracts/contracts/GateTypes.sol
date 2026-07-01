// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {euint128} from "@fhevm/solidity/lib/FHE.sol";

// M26.0b: shared listing / dispute types lifted to FILE LEVEL so
// `FHEListingsGate` and the delegatecall-linked `SettlementLib` reference the
// SAME type across the library boundary (mirrors `EscrowLib.State`/`.Escrow`
// living in `EscrowLib.sol`). The field order/types are byte-identical to the
// previous in-contract declarations, so `FHEListingsGate`'s `listings` array
// and every dependent mapping keep their storage slots — this move is
// size-neutral (see EIP-170-CODE-SIZE-REDUCTION-STRATEGIES.md §5.5).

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
