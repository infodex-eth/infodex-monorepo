// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

library EscrowLib {
    enum Status {
        AwaitingBuyerDecision,
        Reviewed,
        ChallengePeriodEnded,
        // These are for dispute processing.
        InDispute,
        AwaitingRetrial,
        DisputeEndedBuyerWon,
        DisputeEndedPublisherWon,
        // SR5: majority verdict received, holding `escrow.amount` during the
        // 24h appeal window. `finalizeIfAppealWindowClosed` settles the
        // ruling after the window; `appeal` (loser-only) flips the escrow
        // back to InDispute and bumps `Dispute.appealRound`.
        AwaitingFinalization
    }

    // prettier-ignore
    struct Escrow {
        address buyer;          // Slot 0: 20
        uint48 disputeDeadline; // Slot 0: + 6
        Status status;          // Slot 0: + 1 = 27 bytes

        address seller;         // Slot 1: 20
        uint64 itemIdx;         // Slot 1: + 8 = 28 bytes

        address arbitrator;     // Slot 2: 20
        uint96 amount;          // Slot 2: + 12 = 32 bytes

        uint96 buyerDisputeFee; // Slot 3: 12 bytes
        uint48 retrialDeadline; // Slot 3: + 6 = 18 bytes
        // M27: the buyer's 0–10 rating PLUS ONE; `0` = not rated (auto-settle /
        // disputed / pre-decision). Written only by `approveDelivery` (the RATED
        // success path). The plus-one sentinel mirrors
        // `buyerListingEscrowIdPlusOne`: struct sentinel `0` ↔ the
        // `EscrowCompleted` event sentinel `255`. Fresh-deploy field — no
        // storage-upgrade concern.
        uint8 ratingPlusOne;    // Slot 3: + 1 = 19 bytes

        // M22.3 (M-COVER): coverage committed to THIS escrow at buy time
        // (`min(freeStake, snapshotCourtCost + snapshotDeterrence)` the buyer
        // demanded; 0 for a floor-0 buyer who opted into shared coverage). The
        // single per-escrow cap for all reputation credits (M6) and the
        // settlement slash cap, snapshotted at buy so a post-buy `topUpStake`
        // cannot inflate it.
        uint128 reservedCoverageWei; // Slot 4: 16 bytes
    }

    // M23.0: per-listing average-rating accumulator. A *soft, supplementary*
    // trust signal (game-theory.md §"On the workings of trust value"), entirely
    // distinct from the hard coverage / `getTrustValue` metric. Accumulated only
    // on the RATED success path (`approveDelivery`); auto-settled deals (the 255
    // sentinel in `claimPassedDeadline`) and disputed sales contribute nothing.
    // Both fields are `uint128` so `{sum, count}` pack into one slot; `rating`
    // is bounded `< 11` by `InvalidRating`, so neither can realistically
    // overflow. The displayed average is `sum / count`, computed off-chain.
    struct RatingAgg {
        uint128 sum;
        uint128 count;
    }

    // Master state struct stored by the main contract. The two reputation
    // mappings track per-publisher stake-on-success / stake-on-loss under the
    // SR1 stake-based reputation model (see STAKE_REDESIGN_SPEC.md §3.1.4 and
    // game-theory.md §"On the workings of trust value").
    struct State {
        uint256 nextEscrowId;
        uint256 feeStoreBalanceWei;
        mapping(uint256 => Escrow) escrows;
        mapping(address => uint256) pendingWithdrawals;
        mapping(address => uint256) publisherStakeOnSuccess;
        mapping(address => uint256) publisherStakeOnLoss;
        // M23.0: per-listing average-rating accumulator, keyed by listing index
        // (`escrow.itemIdx`). Appended as the FINAL member so every existing
        // member keeps its storage slot. See `RatingAgg` + `approveDelivery`.
        mapping(uint64 => RatingAgg) listingRatings;
    }

    // --- Events ---
    event EscrowCreated(
        uint256 indexed escrowId,
        address indexed buyer,
        address indexed seller,
        uint64 itemIdx,
        uint96 amount
    );
    event EscrowDisputed(uint256 indexed escrowId);
    event EscrowResolved(uint256 indexed escrowId, address winner);
    // B0: `buyer` indexed so the buyer's purchases view can filter completed
    // escrows by wallet. `rating == 255` (set by `claimPassedDeadline`) means
    // the buyer never rated — the indexed buyer is still the escrow's buyer.
    event EscrowCompleted(uint256 indexed escrowId, address indexed buyer, uint8 rating);
    event FundsQueued(address indexed user, uint256 amount);

    // --- Errors ---
    error OnlyBuyer();
    error DisputeWindowClosed();
    error InvalidState();
    error InvalidRating();
    error DisputeWindowStillOpen();
    error OnlyArbitrator();
    error NotDisputed();
    error InvalidWinner();
    error NoFundsToWithdraw();

    // --- Functions ---
    function createEscrow(
        State storage self,
        address _buyer,
        address _seller,
        address _arbitrator,
        uint64 _itemIdx,
        uint96 _amount,
        uint48 _disputeWindow,
        uint128 _reservedCoverageWei
    ) public returns (uint256) {
        uint256 escrowId = self.nextEscrowId++;

        self.escrows[escrowId] = Escrow({
            buyer: _buyer,
            seller: _seller,
            arbitrator: _arbitrator,
            itemIdx: _itemIdx,
            amount: _amount,
            buyerDisputeFee: 0,
            retrialDeadline: 0,
            ratingPlusOne: 0,
            disputeDeadline: uint48(block.timestamp + _disputeWindow),
            status: Status.AwaitingBuyerDecision,
            reservedCoverageWei: _reservedCoverageWei
        });

        emit EscrowCreated(escrowId, _buyer, _seller, _itemIdx, _amount);
        return escrowId;
    }

    function raiseDispute(
        State storage self,
        uint256 _escrowId,
        address _caller,
        uint96 _buyerDisputeFee
    ) public {
        Escrow storage escrow = self.escrows[_escrowId];
        require(_caller == escrow.buyer, OnlyBuyer());
        require(block.timestamp <= escrow.disputeDeadline, DisputeWindowClosed());
        require(escrow.status == Status.AwaitingBuyerDecision, InvalidState());

        escrow.buyerDisputeFee = _buyerDisputeFee;
        escrow.status = Status.InDispute;
        emit EscrowDisputed(_escrowId);
    }

    // Buyer accepts the item early, bypassing the dispute window. M22.3 (M6):
    // reputation on the success path is credited from `escrow.reservedCoverageWei`
    // — the coverage the buyer reserved at buy time — instead of a live
    // `_capWei(listing)` read. This is the buy-time snapshot, so a publisher
    // can no longer `topUpStake` to the ceiling just before approval to farm
    // reputation, and a floor-0 deal (`reservedCoverageWei == 0`) builds zero
    // reputation (only genuinely at-risk capital earns trust; spec §2.1/§2.2).
    function approveDelivery(
        State storage self,
        uint256 _escrowId,
        address _caller,
        uint8 rating
    ) public {
        require(rating < 11, InvalidRating());
        Escrow storage escrow = self.escrows[_escrowId];
        require(_caller == escrow.buyer, OnlyBuyer());
        require(escrow.status == Status.AwaitingBuyerDecision, InvalidState());

        escrow.status = Status.Reviewed;
        self.pendingWithdrawals[escrow.seller] += escrow.amount;
        self.publisherStakeOnSuccess[escrow.seller] += escrow.reservedCoverageWei;

        // M23.0: accumulate the buyer's rating into the per-listing average
        // (RATED success path ONLY — `claimPassedDeadline`'s 255 sentinel and
        // disputed sales are intentionally excluded, so `count` is the number of
        // genuine 0–10 ratings). `rating` is `< 11` by the guard above, so these
        // `uint128` accumulators cannot realistically overflow.
        RatingAgg storage agg = self.listingRatings[escrow.itemIdx];
        agg.sum += rating;
        agg.count += 1;

        // M27: persist the rating on the escrow itself (plus-one sentinel; `0`
        // = not rated) so buyer views read it back via `getEscrow` instead of
        // scanning `EscrowCompleted` logs from the deploy floor. The
        // `rating < 11` guard above bounds `rating + 1` inside `uint8`.
        escrow.ratingPlusOne = rating + 1;

        emit EscrowCompleted(_escrowId, escrow.buyer, rating);
        emit FundsQueued(escrow.seller, escrow.amount);
    }

    // Seller claims funds after deadline passes without dispute. M22.3 (M6):
    // success reputation credited from the buy-time `escrow.reservedCoverageWei`
    // snapshot (see `approveDelivery`).
    function claimPassedDeadline(State storage self, uint256 _escrowId) public {
        Escrow storage escrow = self.escrows[_escrowId];
        require(block.timestamp >= escrow.disputeDeadline, DisputeWindowStillOpen());
        require(escrow.status == Status.AwaitingBuyerDecision, InvalidState());

        escrow.status = Status.ChallengePeriodEnded;
        self.pendingWithdrawals[escrow.seller] += escrow.amount;
        self.publisherStakeOnSuccess[escrow.seller] += escrow.reservedCoverageWei;

        // M27 correspondence: event sentinel `255` (unrated) ↔ struct sentinel
        // `escrow.ratingPlusOne == 0` — this path writes no rating.
        emit EscrowCompleted(_escrowId, escrow.buyer, 255);
        emit FundsQueued(escrow.seller, escrow.amount);
    }

    // SR5: arbitrator callback transitions status into a holding state for the
    // appeal window. No funds move and no reputation flips here —
    // `_ruling == 0` lands the escrow in `AwaitingRetrial` (buyer can tie-
    // appeal at 0, otherwise `triggerDefaultFinalization` after the window);
    // `_ruling == 1 / 2` lands in `AwaitingFinalization` (the losing party
    // may file a majority appeal during the window; otherwise
    // `finalizeIfAppealWindowClosed` settles the ruling). M16.1: a library
    // can't hold immutables, so the gate threads its deploy-configured
    // `appealWindow` (production default 24h per game-theory.md §"Appeals")
    // in via `_appealWindow` rather than a hardcoded literal. Terminal-round
    // fix: the gate passes `_appealWindow == 0` for the terminal round
    // (appealRound == 2) — no appeal can survive there, so the window would be
    // dead time; `retrialDeadline == block.timestamp` then lets the gate's
    // `<`-guarded terminators settle immediately.
    function resolveDispute(
        State storage self,
        uint256 _escrowId,
        address _caller,
        uint256 _ruling,
        uint48 _appealWindow
    ) public returns (address buyer, address seller) {
        Escrow storage escrow = self.escrows[_escrowId];
        require(_caller == escrow.arbitrator, OnlyArbitrator());
        require(
            escrow.status == Status.InDispute || escrow.status == Status.AwaitingRetrial,
            NotDisputed()
        );
        require(_ruling == 0 || _ruling == 1 || _ruling == 2, InvalidWinner());

        escrow.retrialDeadline = uint48(block.timestamp + _appealWindow);
        escrow.status = _ruling == 0 ? Status.AwaitingRetrial : Status.AwaitingFinalization;

        return (escrow.buyer, escrow.seller);
    }

    // SR5: invoked by the gate's `finalizeIfAppealWindowClosed` once the 24h
    // appeal window on a `AwaitingFinalization` escrow closes without an
    // appeal. Routes `escrow.amount` to the winner and flips the reputation
    // counter for the publisher (stake-on-success on seller-wins, stake-on-
    // loss on buyer-wins). M22.3 (M6): the reputation delta is the buy-time
    // `escrow.reservedCoverageWei` snapshot, so appeal-driven growth of
    // `listing.stakedWei` (or a post-buy `topUpStake`) cannot inflate the
    // publisher's stakeOnLoss / stakeOnSuccess counter.
    function settleAtRuling(
        State storage self,
        uint256 _escrowId,
        uint256 _ruling
    ) public returns (address buyer, address seller) {
        Escrow storage escrow = self.escrows[_escrowId];
        require(escrow.status == Status.AwaitingFinalization, InvalidState());
        require(_ruling == 1 || _ruling == 2, InvalidWinner());

        bool buyerWon = _ruling == 2;
        address _winner = buyerWon ? escrow.buyer : escrow.seller;

        escrow.status = buyerWon ? Status.DisputeEndedBuyerWon : Status.DisputeEndedPublisherWon;

        self.pendingWithdrawals[_winner] += escrow.amount;
        if (buyerWon) {
            self.publisherStakeOnLoss[escrow.seller] += escrow.reservedCoverageWei;
        } else {
            self.publisherStakeOnSuccess[escrow.seller] += escrow.reservedCoverageWei;
        }
        emit FundsQueued(_winner, escrow.amount);
        emit EscrowResolved(_escrowId, _winner);

        return (escrow.buyer, escrow.seller);
    }

    // SR5: reopen a holding escrow back into InDispute when an appeal is
    // filed. Both `AwaitingRetrial` (tie / no-majority) and
    // `AwaitingFinalization` (majority) are valid sources — the appellant
    // eligibility check lives on the gate. The retrialDeadline is left as
    // the prior 24h timer; the JurorCourt side resets its own vote window.
    function reopenForAppeal(State storage self, uint256 _escrowId) public {
        Escrow storage escrow = self.escrows[_escrowId];
        require(
            escrow.status == Status.AwaitingRetrial || escrow.status == Status.AwaitingFinalization,
            InvalidState()
        );
        escrow.status = Status.InDispute;
    }

    // M22.4 (M7): a buyer-abandoned no-majority verdict is court indecision,
    // NOT a finding against the buyer. The seller still receives the escrowed
    // amount (their goods were delivered and the buyer walked away from the
    // dispute), but it scores ZERO success reputation — `getTrustValue` must
    // never read it as a clean settled deal. The buyer-fee split (deterrence
    // refund vs platform courtCost) is handled by the caller
    // (`triggerDefaultFinalization`). The success credit that previously lived
    // here (`publisherStakeOnSuccess += reservedCoverageWei`) is intentionally
    // dropped: jurors == platform could force a no-majority at will and farm
    // the seller perfect-trust reputation off an abandoned dispute (grief).
    function forceFinalize(
        State storage self,
        uint256 _escrowId
    ) public returns (address buyer, address seller) {
        Escrow storage escrow = self.escrows[_escrowId];
        require(escrow.status == Status.AwaitingRetrial, InvalidState());
        require(block.timestamp > escrow.retrialDeadline, DisputeWindowStillOpen());

        // Default to seller wins.
        escrow.status = Status.DisputeEndedPublisherWon;

        self.pendingWithdrawals[escrow.seller] += escrow.amount;

        emit FundsQueued(escrow.seller, escrow.amount);
        emit EscrowResolved(_escrowId, escrow.seller);

        return (escrow.buyer, escrow.seller);
    }

    // Calculates and resets funds for withdrawal (Checks & Effects).
    function processWithdrawal(State storage self, address _user) public returns (uint256) {
        uint256 amount = self.pendingWithdrawals[_user];
        require(amount > 0, NoFundsToWithdraw());

        self.pendingWithdrawals[_user] = 0; // Effect

        return amount; // Interaction handled by parent contract
    }
}
