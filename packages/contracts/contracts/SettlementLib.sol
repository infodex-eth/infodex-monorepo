// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {EscrowLib} from "./EscrowLib.sol";
import {Listing, RoundContribution} from "./GateTypes.sol";

/// @title SettlementLib
/// @notice M26.0b: the dispute-settlement math extracted out of
///         `FHEListingsGate` into a third external (delegatecall-linked)
///         library — the exact pattern `EscrowLib` / `DoublyLinkedListingsLib`
///         already use — to claw back ~1,240 B of the gate's deployed bytecode
///         under the EIP-170 limit (see EIP-170-CODE-SIZE-REDUCTION-STRATEGIES
///         .md §5.5). It holds NO storage: every function runs on the GATE's
///         storage via delegatecall and receives the gate's storage as explicit
///         pointers (`EscrowLib.State`, the `Listing`, and the per-escrow /
///         per-listing / per-publisher mappings) plus value args.
///
///         `finalRound` is computed gate-side (from `IJurorCourt.getAppealRound`)
///         and passed in, so this library needs NO arbitrator reference. The
///         slash amount is RETURNED so the gate keeps emitting its own
///         `StakeSlashed` / `BuyerFeeSlashed` events (their declarations stay on
///         the gate, behaviour-identical including log order).
library SettlementLib {
    using SafeCast for uint256;

    /// @notice The contingent-refund walk + juror/platform routing for
    ///         `FHEListingsGate.finalizeIfAppealWindowClosed`. Body relocated
    ///         verbatim from the gate's former `_applyContingentSettlement`; the
    ///         only changes are that `finalRound` arrives as a parameter (was an
    ///         inline `_disputeAppealRound` call) and the two `emit` sites set
    ///         the `slashedWei` return value instead (the gate emits).
    /// @param escrowState            The gate's `EscrowLib.State` (delegatecall).
    /// @param listing                The disputed escrow's listing (storage).
    /// @param publisherCourtStakeWei Per-escrow publisher court-stake side.
    /// @param buyerCourtStakeWei     Per-escrow buyer court-stake side.
    /// @param publisherAppealHeldWei Per-escrow publisher appeal-held bucket (H2).
    /// @param reservedStakeWei       Per-listing reserved-coverage aggregate.
    /// @param publisherLockedStakeWei Per-publisher O(1) locked-stake aggregate.
    /// @param appealContributions    Per-(dispute, round) contribution records.
    /// @param escrowId               The settling escrow.
    /// @param listingIdx             `escrow.itemIdx` (the listing index).
    /// @param disputeID              The dispute id (indexes `appealContributions`).
    /// @param buyer                  `escrow.buyer`.
    /// @param ruling                 Final ruling (1 = seller wins, 2 = buyer wins).
    /// @param majority               The majority jurors (paid the juror pool).
    /// @param finalRound             Gate-computed appeal round (loop bound).
    /// @return slashedWei            Buyer-wins: the publisher base slashed;
    ///                               seller-wins: `jurorPool + deterrence`. The
    ///                               gate emits `StakeSlashed`/`BuyerFeeSlashed`
    ///                               with this value.
    function applyContingentSettlement(
        EscrowLib.State storage escrowState,
        Listing storage listing,
        mapping(uint256 => uint128) storage publisherCourtStakeWei,
        mapping(uint256 => uint128) storage buyerCourtStakeWei,
        mapping(uint256 => uint128) storage publisherAppealHeldWei,
        mapping(uint64 => uint128) storage reservedStakeWei,
        mapping(address => uint256) storage publisherLockedStakeWei,
        mapping(uint256 => mapping(uint8 => RoundContribution)) storage appealContributions,
        uint256 escrowId,
        uint64 listingIdx,
        uint256 disputeID,
        address buyer,
        uint256 ruling,
        address[] memory majority,
        uint8 finalRound
    ) public returns (uint256 slashedWei) {
        uint256 deterrenceWei = uint256(listing.snapshotDeterrenceWei);

        // Walk per-round contributions to compute the loser's contingent
        // refund — sum of contingents whose appellant is the final loser.
        address loser = ruling == 2 ? listing.publisher : buyer;
        uint256 loserContingentRefund;
        for (uint8 r = 1; r <= finalRound; r++) {
            RoundContribution storage rc = appealContributions[disputeID][r];
            if (rc.appellant == loser) {
                loserContingentRefund += uint256(rc.contingentToOpponentWei);
            }
        }

        if (ruling == 2) {
            // BUYER WINS (publisher loses). Jurors paid the full publisher
            // court-stake side (= publisherCourtStakeWei = snapshot + appeal-
            // held). Platform paid from publisher's deterrence. The juror pool
            // is funded from three sources, NOT all from the shared base:
            //   • the snapshot (base-backed) courtCost → `listing.stakedWei`,
            //     clamped to the §3.1.5-diluted base available (under-staked
            //     gap funded by buyer's prepaid courtCost — the SR1 invariant);
            //   • the appeal-held portion → `publisherAppealHeldWei` (M22.2a/H2
            //     de-shared bucket; per-escrow, always fully available — its
            //     drain can never desync a concurrent escrow's base).
            uint256 jurorPool = uint256(publisherCourtStakeWei[escrowId]);
            // H2: the §3.1.5 base-slash clamp now operates on the BASE-backed
            // snapshot portion only (jurorPool − appealHeld), since the appeal-
            // held portion no longer lives in `listing.stakedWei`. With no
            // appeals appealHeld == 0 ⇒ baseCourtCost == jurorPool (the §6.10
            // dilution guard is unchanged).
            uint256 appealHeld = uint256(publisherAppealHeldWei[escrowId]);
            uint256 baseCourtCost = jurorPool - appealHeld;
            // M22.3 (M-COVER): cap the BASE draw at this escrow's own reserved
            // coverage + whatever base is currently free — NOT the whole
            // `listing.stakedWei`, part of which is reserved to concurrent
            // escrows. `drawableBase = reservedCoverageWei + (stakedWei −
            // reservedStakeWei) ≤ stakedWei`, so the `listing.stakedWei -=`
            // below cannot underflow and `stakedWei ≥ reservedStakeWei` survives
            // (after this escrow's reservation is released in `_unlockStake`).
            // This LAYERS on the H2 base-only slash: only the base-backed
            // snapshot+deterrence portion is capped; the per-escrow
            // `publisherAppealHeldWei` bucket is always fully available and is
            // never reserved (M22.2a carry-forward). Floor-0 buys
            // (reservedCoverageWei == reservedStakeWei == 0) ⇒ drawableBase ==
            // stakedWei, i.e. identical to the pre-M-COVER §3.1.5 clamp.
            uint256 freeBase = uint256(listing.stakedWei) - uint256(reservedStakeWei[listingIdx]);
            uint256 drawableBase =
                uint256(escrowState.escrows[escrowId].reservedCoverageWei) + freeBase;
            uint256 fromStakeJurors = baseCourtCost > drawableBase ? drawableBase : baseCourtCost;
            uint256 drawableLeftAfterJurors = drawableBase - fromStakeJurors;
            uint256 fromStakePlatform =
                drawableLeftAfterJurors > deterrenceWei ? deterrenceWei : drawableLeftAfterJurors;
            uint256 slashedBase = fromStakeJurors + fromStakePlatform;
            // M22.8 (L2): SafeCast. `slashedBase <= drawableBase <= stakedWei`
            // (uint128) by construction, so defense-in-depth.
            listing.stakedWei -= slashedBase.toUint128();
            // M22.4 (M-REP): the slashed base leaves the aggregate.
            publisherLockedStakeWei[listing.publisher] -= slashedBase;
            // M26.0b: returned to the gate, which emits StakeSlashed(listingIdx,
            // escrowId, slashedBase) — identical args, same log order.
            slashedWei = slashedBase;

            // Jurors paid the full jurorPool: fromStakeJurors (base) + appealHeld
            // (bucket) + buyerCourtCostGap (buyer prepaid). The gap is the
            // SHORTFALL in the base-backed snapshot portion only — the appeal-
            // held portion is always covered by the bucket, so it is NOT part
            // of the gap (pre-H2 it used jurorPool here, which underflowed
            // `buyerCourtRefund` once a concurrent escrow drained the base).
            uint256 buyerCourtCostGap = baseCourtCost - fromStakeJurors;
            if (majority.length > 0) {
                uint256 payoutPerJuror = jurorPool / majority.length;
                for (uint i = 0; i < majority.length; i++) {
                    escrowState.pendingWithdrawals[majority[i]] += payoutPerJuror;
                }
                // M22.0 (L5): sweep the indivisible remainder to the fee store
                // so no wei is stranded — keeps the solvency books exactly tight
                // (precondition for M22.1's exact balance equation).
                escrowState.feeStoreBalanceWei += jurorPool - payoutPerJuror * majority.length;
            } else {
                escrowState.feeStoreBalanceWei += jurorPool;
            }
            escrowState.feeStoreBalanceWei += fromStakePlatform;

            // Buyer's refund:
            //   (a) buyer's deterrence (D) refunds in full;
            //   (b) buyer's court-stake side returns to buyer LESS the
            //       publisher's contingent that stayed on buyer's side
            //       (loserContingentRefund — publisher = loser);
            //   (c) the under-staked gap (buyerCourtCostGap) is what the
            //       buyer "loses" funding jurors directly per SR1.
            uint256 buyerCourtRefund =
                uint256(buyerCourtStakeWei[escrowId]) - loserContingentRefund - buyerCourtCostGap;
            escrowState.pendingWithdrawals[buyer] += deterrenceWei + buyerCourtRefund;

            // Loser contingent refund (publisher) — their contributions to
            // buyer's side return to them.
            if (loserContingentRefund > 0) {
                escrowState.pendingWithdrawals[listing.publisher] += loserContingentRefund;
            }
            // Drain bookkeeping. H2: the appeal-held bucket was consumed into
            // the juror pool above — zero it alongside the court-stake slots.
            publisherCourtStakeWei[escrowId] = 0;
            buyerCourtStakeWei[escrowId] = 0;
            publisherAppealHeldWei[escrowId] = 0;
        } else {
            // SELLER WINS (buyer loses). Jurors paid from buyer's court-
            // stake side; platform paid buyer's deterrence. Publisher keeps
            // their initial-snapshot court-stake in `listing.stakedWei`
            // (SR1: untouched on seller-wins — `_unlockStake` returns it on
            // the sold-out branch). Only appeal-driven additions resolve here:
            // publisher's own appeal top-ups refund to publisher; buyer's
            // contingent contribs (buyer = loser) refund to buyer. M22.2a (H2):
            // both now drain from the per-escrow `publisherAppealHeldWei`
            // bucket (not the shared `listing.stakedWei`), so `listing.stakedWei`
            // is left fully intact on a seller win — no clamp can mask a
            // cross-escrow base drain here any more.
            uint256 jurorPool = uint256(buyerCourtStakeWei[escrowId]);
            if (majority.length > 0) {
                uint256 payoutPerJuror = jurorPool / majority.length;
                for (uint i = 0; i < majority.length; i++) {
                    escrowState.pendingWithdrawals[majority[i]] += payoutPerJuror;
                }
                // M22.0 (L5): sweep the indivisible remainder to the fee store
                // so no wei is stranded — keeps the solvency books exactly tight
                // (precondition for M22.1's exact balance equation).
                escrowState.feeStoreBalanceWei += jurorPool - payoutPerJuror * majority.length;
            } else {
                escrowState.feeStoreBalanceWei += jurorPool;
            }
            escrowState.feeStoreBalanceWei += deterrenceWei;
            // M26.0b: returned to the gate, which emits BuyerFeeSlashed(
            // listingIdx, escrowId, jurorPool + deterrenceWei) — identical args.
            slashedWei = jurorPool + deterrenceWei;

            // Refund publisher's own appeal top-ups (the portion of
            // publisher-side growth that the publisher actually paid in,
            // separate from buyer's contingent contribs which refund to
            // buyer below). Initial snapshotCourtCostWei stays in
            // `listing.stakedWei` so the SR1 invariant (stake untouched on
            // seller-wins) holds at round 0.
            //
            //   publisherCourtStakeWei = snapshot + publisher own + buyer contingent
            //   publisherAppealOwn     = publisher own = publisherCourtStakeWei
            //                            - snapshot - loserContingentRefund.
            //
            // (loserContingentRefund is the buyer-as-loser's contingent
            // contribs that went to publisher's side.)
            uint256 publisherAppealOwn =
                uint256(publisherCourtStakeWei[escrowId]) -
                    uint256(listing.snapshotCourtCostWei) -
                    loserContingentRefund;
            // H2: the appeal-held bucket holds EXACTLY this escrow's appeal
            // portion (publisher own + buyer contingent == publisherAppealOwn
            // + loserContingentRefund). Drain it from the per-escrow bucket
            // (which zeroes it and reverts on any drift) — the old masking
            // clamp against `listing.stakedWei` is deleted: with appeal funds
            // de-shared, a refund can never exceed the per-escrow bucket, so
            // the only thing the clamp ever did was hide the H2 insolvency
            // (clamped deduction + full refund). `listing.stakedWei` (base
            // deterrence stake) is untouched on a seller win (SR1).
            uint256 stakeDeduction = publisherAppealOwn + loserContingentRefund;
            // M22.8 (L2): SafeCast. The bucket holds EXACTLY this escrow's appeal
            // portion (== stakeDeduction) by construction, so defense-in-depth.
            publisherAppealHeldWei[escrowId] -= stakeDeduction.toUint128();

            if (publisherAppealOwn > 0) {
                escrowState.pendingWithdrawals[listing.publisher] += publisherAppealOwn;
            }
            if (loserContingentRefund > 0) {
                escrowState.pendingWithdrawals[buyer] += loserContingentRefund;
            }
            publisherCourtStakeWei[escrowId] = 0;
            buyerCourtStakeWei[escrowId] = 0;
        }
    }

    /// @notice The contingent-refund walk + residual refunds + 50/50 split for
    ///         `FHEListingsGate.executeAppealFallback` (the abandoned-retrial
    ///         terminal). Body relocated verbatim from the gate; `finalRound`
    ///         arrives as a parameter (was an inline `_disputeAppealRound`
    ///         call). The gate keeps the guards, the `wasFallback`/`status`
    ///         writes, `_unlockStake`, and the `Ruling`/`FallbackSettled` emits.
    ///         Shares the contingent-walk shape with `applyContingentSettlement`
    ///         so the optimizer de-dups it inside the library (the gate sheds
    ///         both copies). Platform balance is intentionally untouched.
    /// @param escrowState            The gate's `EscrowLib.State` (delegatecall).
    /// @param listing                The disputed escrow's listing (storage).
    /// @param publisherCourtStakeWei Per-escrow publisher court-stake side.
    /// @param buyerCourtStakeWei     Per-escrow buyer court-stake side.
    /// @param publisherAppealHeldWei Per-escrow publisher appeal-held bucket (H2).
    /// @param reservedStakeWei       Per-listing reserved-coverage aggregate. M26.0b
    ///                               (C2): the free-base refund reserves this much
    ///                               for the live sibling escrows.
    /// @param publisherLockedStakeWei Per-publisher O(1) locked-stake aggregate.
    /// @param appealContributions    Per-(dispute, round) contribution records.
    /// @param escrowId               The settling escrow.
    /// @param disputeID              The dispute id (indexes `appealContributions`).
    /// @param finalRound             Gate-computed appeal round (loop bound).
    function applyAppealFallback(
        EscrowLib.State storage escrowState,
        Listing storage listing,
        mapping(uint256 => uint128) storage publisherCourtStakeWei,
        mapping(uint256 => uint128) storage buyerCourtStakeWei,
        mapping(uint256 => uint128) storage publisherAppealHeldWei,
        mapping(uint64 => uint128) storage reservedStakeWei,
        mapping(address => uint256) storage publisherLockedStakeWei,
        mapping(uint256 => mapping(uint8 => RoundContribution)) storage appealContributions,
        uint256 escrowId,
        uint256 disputeID,
        uint8 finalRound
    ) public {
        EscrowLib.Escrow storage escrow = escrowState.escrows[escrowId];

        // Walk contingent contributions: refund each appellant's contingent
        // contribution from the opposing side back to them. The all-tie path
        // (no majority verdicts across rounds) has no contributions and the
        // walk is a no-op — the simple "refund each side's accumulated
        // balance" rule then holds. On a mixed path (majority verdict
        // followed by tie rounds), contingent refunds redistribute so that
        // every contributor recovers what they paid (game-theory.md
        // §"Appeals" closing paragraph).
        for (uint8 r = 1; r <= finalRound; r++) {
            RoundContribution storage rc = appealContributions[disputeID][r];
            uint128 contingent = rc.contingentToOpponentWei;
            if (contingent == 0) continue;
            address appellant = rc.appellant;
            escrowState.pendingWithdrawals[appellant] += uint256(contingent);
            if (appellant == listing.publisher) {
                // publisher's contingent landed on buyer's side
                buyerCourtStakeWei[escrowId] -= contingent;
            } else {
                // buyer's contingent landed on the publisher-side appeal-held
                // bucket (M22.2a/H2: de-shared from listing.stakedWei) — drain
                // it from there. The old unclamped `listing.stakedWei -=
                // contingent` underflowed (permanent lock) once a concurrent
                // escrow had drained the shared base below this contingent.
                publisherAppealHeldWei[escrowId] -= contingent;
                publisherCourtStakeWei[escrowId] -= contingent;
            }
        }

        // Refund the remaining balances. Buyer gets their court-stake side +
        // their initial deterrence. The publisher gets BOTH residuals, each
        // routed to the same wallet (escrow.seller == listing.publisher):
        //   • the FREE base deterrence stake — M26.0b (C2): only the base NOT
        //     reserved to a live sibling escrow refunds here. On a multi-copy
        //     listing `listing.stakedWei` is the SHARED base backing every
        //     concurrent escrow and `reservedStakeWei[idx] = Σ reservedCoverage`
        //     over the live ones; refunding the whole slot would steal the
        //     siblings' coverage and underflow-lock their settlement / any new
        //     buy / the trust read (this mirrors the buyer-wins `drawableBase`
        //     cap in `applyContingentSettlement`). When THIS is the sole live
        //     escrow (`liveEscrowCount == 1`, still counting the terminating one
        //     — the gate's `_unlockStake` runs AFTER this delegate) the whole
        //     base is free, so the degenerate single-escrow path is byte-for-byte
        //     the old full refund;
        //   • appeal-held residual (publisherAppealHeldWei) — the publisher's
        //     own appeal top-ups that survive after the contingent walk drained
        //     the buyer's contingents above.
        escrowState.pendingWithdrawals[escrow.buyer] +=
            uint256(buyerCourtStakeWei[escrowId]) + uint256(listing.snapshotDeterrenceWei);
        uint128 reserved = reservedStakeWei[escrow.itemIdx];
        uint128 stakeSlot = listing.stakedWei;
        // Only the FREE base (stake not reserved to a live sibling) refunds to
        // the publisher; the sole-live-escrow case frees the whole base.
        // `reserved ≤ stakeSlot` is a maintained invariant so the subtraction
        // cannot underflow, and `reservedStakeWei[idx] ≤ stakedWei` survives.
        uint128 refundBase = listing.liveEscrowCount == 1 ? stakeSlot : (stakeSlot - reserved);
        listing.stakedWei = stakeSlot - refundBase;
        // M22.4 (M-REP): the refunded base leaves the aggregate. The subsequent
        // `_unlockStake` sold-out branch only zeroes `stakedWei` on a Sold
        // listing's LAST escrow, and only the `liveEscrowCount == 1` path zeroes
        // the slot here, so there is never a double-decrement.
        publisherLockedStakeWei[listing.publisher] -= uint256(refundBase);
        uint128 appealResidual = publisherAppealHeldWei[escrowId];
        escrowState.pendingWithdrawals[escrow.seller] +=
            uint256(refundBase) + uint256(appealResidual);

        // 50/50 split of the listing price.
        uint256 half = uint256(escrow.amount) / 2;
        uint256 buyerHalf = uint256(escrow.amount) - half;
        escrowState.pendingWithdrawals[escrow.buyer] += buyerHalf;
        escrowState.pendingWithdrawals[escrow.seller] += half;

        buyerCourtStakeWei[escrowId] = 0;
        publisherCourtStakeWei[escrowId] = 0;
        publisherAppealHeldWei[escrowId] = 0;
    }
}
