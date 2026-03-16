// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

library EscrowLib {
    enum Status {
        AwaitingBuyerDecision,
        Reviewed,
        ChallengePeriodEnded,
        // These are for dispute processing.
        InDispute,
        DisputeEndedBuyerWon,
        DisputeEndedPublisherWon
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
    }

    // Master state struct stored by the main contract
    struct State {
        uint256 nextEscrowId;
        mapping(uint256 => Escrow) escrows;
        mapping(address => uint256) pendingWithdrawals; // For Pull-over-Push pattern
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
    event EscrowCompleted(uint256 indexed escrowId, uint8 rating);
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
        uint48 _disputeWindow
    ) internal returns (uint256) {
        uint256 escrowId = self.nextEscrowId++;

        // Buying your own listing is a way to remove it from the unsold feed.
        uint48 disputeWindow = _buyer == _seller ? 0 : _disputeWindow;
        self.escrows[escrowId] = Escrow({
            buyer: _buyer,
            seller: _seller,
            arbitrator: _arbitrator,
            itemIdx: _itemIdx,
            amount: _amount,
            disputeDeadline: uint48(block.timestamp + disputeWindow),
            status: Status.AwaitingBuyerDecision
        });

        emit EscrowCreated(escrowId, _buyer, _seller, _itemIdx, _amount);
        return escrowId;
    }

    function raiseDispute(State storage self, uint256 _escrowId, address _caller) internal {
        Escrow storage escrow = self.escrows[_escrowId];
        require(_caller == escrow.buyer, OnlyBuyer());
        require(block.timestamp <= escrow.disputeDeadline, DisputeWindowClosed());
        require(escrow.status == Status.AwaitingBuyerDecision, InvalidState());

        escrow.status = Status.InDispute;
        emit EscrowDisputed(_escrowId);
    }

    // Buyer accepts the item early, bypassing the dispute window
    function approveDelivery(
        State storage self,
        uint256 _escrowId,
        address _caller,
        uint8 rating
    ) internal {
        require(rating < 11, InvalidRating());
        Escrow storage escrow = self.escrows[_escrowId];
        require(_caller == escrow.buyer, OnlyBuyer());
        require(escrow.status == Status.AwaitingBuyerDecision, InvalidState());

        escrow.status = Status.Reviewed;
        self.pendingWithdrawals[escrow.seller] += escrow.amount;

        emit EscrowCompleted(_escrowId, rating);
        emit FundsQueued(escrow.seller, escrow.amount);
    }

    // Seller claims funds after deadline passes without dispute
    function claimPassedDeadline(State storage self, uint256 _escrowId) internal {
        Escrow storage escrow = self.escrows[_escrowId];
        require(block.timestamp >= escrow.disputeDeadline, DisputeWindowStillOpen());
        require(escrow.status == Status.AwaitingBuyerDecision, InvalidState());

        escrow.status = Status.ChallengePeriodEnded;
        self.pendingWithdrawals[escrow.seller] += escrow.amount;

        emit EscrowCompleted(_escrowId, 255);
        emit FundsQueued(escrow.seller, escrow.amount);
    }

    // Arbitrator resolves a disputed escrow
    function resolveDispute(
        State storage self,
        uint256 _escrowId,
        address _caller,
        address _winner
    ) internal {
        Escrow storage escrow = self.escrows[_escrowId];
        require(_caller == escrow.arbitrator, OnlyArbitrator());
        require(escrow.status == Status.InDispute, NotDisputed());
        bool buyerWon = _winner == escrow.buyer;
        bool sellerWon = _winner == escrow.seller;
        require(buyerWon || sellerWon, InvalidWinner());

        escrow.status = buyerWon ? Status.DisputeEndedBuyerWon : Status.DisputeEndedPublisherWon;
        self.pendingWithdrawals[_winner] += escrow.amount;

        emit EscrowResolved(_escrowId, _winner);
        emit FundsQueued(_winner, escrow.amount);
    }

    // Calculates and resets funds for withdrawal (Checks & Effects)
    function processWithdrawal(State storage self, address _user) internal returns (uint256) {
        uint256 amount = self.pendingWithdrawals[_user];
        require(amount > 0, NoFundsToWithdraw());

        self.pendingWithdrawals[_user] = 0; // Effect

        return amount; // Interaction handled by parent contract
    }
}
