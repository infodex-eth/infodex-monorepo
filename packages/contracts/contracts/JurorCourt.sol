// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import {IArbitrator} from "./IArbitrator.sol";
import {IArbitrable} from "./IArbitrable.sol";
import {FHE, euint128, ebool, externalEuint128} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

contract JurorCourt is IArbitrator, ZamaEthereumConfig, ReentrancyGuardTransient {
    uint256 private constant ETH_PRICE_IN_USD_8_DECIMALS = 2000_00000000;

    struct Dispute {
        IArbitrable arbitrable;
        uint256 choices;
        uint256 fee;
        uint256 voteDeadline;
        DisputeStatus status;
        uint256 finalRuling;
        euint128 sellerVotesEnc;
        euint128 buyerVotesEnc;
        uint256 numJurors;
        uint256 votesCast;
    }

    mapping(uint256 => Dispute) public disputes;
    uint256 public nextDisputeId;

    // Platform AI Oracle / Admin setup for initial phase
    address public admin;

    // --- Errors ---
    error InsufficientFee();
    error OnlyAdmin();
    error VotingEnded();
    error NotInVotingPhase();
    error AlreadyResolved();
    error VotingNotEnded();
    error AppealsNotImplemented();

    constructor() {
        admin = msg.sender;
    }

    function arbitrationCost(
        bytes calldata _extraData
    ) public pure override returns (uint256 cost) {
        if (_extraData.length == 0) return 0;
        uint256 priceCentsUSD = abi.decode(_extraData, (uint256));
        uint256 weiPerCent = 1e24 / uint256(ETH_PRICE_IN_USD_8_DECIMALS);

        // $5 + 3% of the listing price
        uint256 courtCostCents = 5_00 + (priceCentsUSD * 3) / 100;
        return courtCostCents * weiPerCent;
    }

    function createDispute(
        uint256 _choices,
        bytes calldata _extraData
    ) external payable override returns (uint256 disputeID) {
        disputeID = nextDisputeId++;
        Dispute storage d = disputes[disputeID];
        d.arbitrable = IArbitrable(msg.sender);
        d.choices = _choices;
        d.fee = msg.value;
        d.status = DisputeStatus.Waiting;
        d.voteDeadline = block.timestamp + 3 days;

        // Initialize encrypted vote counters to 0
        d.sellerVotesEnc = FHE.asEuint128(0);
        d.buyerVotesEnc = FHE.asEuint128(0);

        emit DisputeCreation(disputeID, IArbitrable(msg.sender));
    }

    function castVote(
        uint256 disputeID,
        externalEuint128 inputKeyCt,
        bytes calldata inputProof
    ) external {
        // Initially only admin is a juror, later this drafts from a pool based on stake
        if (msg.sender != admin) revert OnlyAdmin();

        Dispute storage d = disputes[disputeID];
        if (block.timestamp > d.voteDeadline) revert VotingEnded();
        if (d.status != DisputeStatus.Waiting) revert NotInVotingPhase();

        // FHE Vote Casting
        // Vote = 1 (Seller Wins), Vote = 2 (Buyer Wins)
        euint128 encryptedVote = FHE.fromExternal(inputKeyCt, inputProof);

        // Ensure standard FHE capability scoping
        FHE.allowThis(encryptedVote);

        // FHE.eq returns ebool
        ebool isSeller = FHE.eq(encryptedVote, FHE.asEuint128(1));
        ebool isBuyer = FHE.eq(encryptedVote, FHE.asEuint128(2));

        // Add to respective counters
        d.sellerVotesEnc = FHE.add(
            d.sellerVotesEnc,
            FHE.select(isSeller, FHE.asEuint128(1), FHE.asEuint128(0))
        );
        d.buyerVotesEnc = FHE.add(
            d.buyerVotesEnc,
            FHE.select(isBuyer, FHE.asEuint128(1), FHE.asEuint128(0))
        );

        d.votesCast += 1;
    }

    // After the deadline, compute the result.
    // In a fully developed fhevm@0.4+ project this uses Gateway decryption callbacks.
    function executeRuling(
        uint256 disputeID,
        uint256 _decryptedSellerVotes,
        uint256 _decryptedBuyerVotes,
        address[] calldata _votedSeller,
        address[] calldata _votedBuyer
    ) external {
        // Protect callback
        if (msg.sender != admin) revert OnlyAdmin();

        Dispute storage d = disputes[disputeID];
        if (d.status != DisputeStatus.Waiting) revert AlreadyResolved();
        if (block.timestamp <= d.voteDeadline) revert VotingNotEnded();

        d.status = DisputeStatus.Solved;

        // Determine winner
        uint256 winningRuling;
        if (_decryptedSellerVotes > _decryptedBuyerVotes) {
            winningRuling = 1; // Seller
        } else if (_decryptedBuyerVotes > _decryptedSellerVotes) {
            winningRuling = 2; // Buyer
        } else {
            // Tie -> default to refusing to rule or a default winner
            winningRuling = 0;
        }

        d.finalRuling = winningRuling;

        // Store juror payout data
        for (uint i = 0; i < _votedSeller.length; i++) {
            disputeJurors[disputeID][_votedSeller[i]] = 1;
            disputeVoters[disputeID].push(_votedSeller[i]);
        }
        for (uint i = 0; i < _votedBuyer.length; i++) {
            disputeJurors[disputeID][_votedBuyer[i]] = 2;
            disputeVoters[disputeID].push(_votedBuyer[i]);
        }

        // Callback to Escrow
        d.arbitrable.rule(disputeID, winningRuling);
    }

    mapping(uint256 => mapping(address => uint256)) public disputeJurors;
    mapping(uint256 => address[]) public disputeVoters;

    function getJurorPayoutData(
        uint256 disputeID
    ) external view returns (address[] memory majority, address[] memory minority) {
        Dispute storage d = disputes[disputeID];
        uint256 winningRuling = d.finalRuling;

        address[] memory voters = disputeVoters[disputeID];

        uint256 majorityCount;
        uint256 minorityCount;
        for (uint i = 0; i < voters.length; i++) {
            if (disputeJurors[disputeID][voters[i]] == winningRuling) majorityCount++;
            else if (disputeJurors[disputeID][voters[i]] != 0) minorityCount++;
        }

        majority = new address[](majorityCount);
        minority = new address[](minorityCount);

        uint256 majIdx;
        uint256 minIdx;
        for (uint i = 0; i < voters.length; i++) {
            uint256 vote = disputeJurors[disputeID][voters[i]];
            if (vote == winningRuling) majority[majIdx++] = voters[i];
            else if (vote != 0) minority[minIdx++] = voters[i];
        }
    }

    // ---- ERC-792 Compliance stubs ----

    function appeal(uint256 _disputeID, bytes calldata _extraData) external payable override {
        revert AppealsNotImplemented();
    }

    function appealCost(
        uint256 _disputeID,
        bytes calldata _extraData
    ) external view override returns (uint256 cost) {
        return 0; // Appeals not yet implemented
    }

    function disputeStatus(
        uint256 _disputeID
    ) external view override returns (DisputeStatus status) {
        return disputes[_disputeID].status;
    }

    function currentRuling(uint256 _disputeID) external view override returns (uint256 ruling) {
        return disputes[_disputeID].finalRuling;
    }
}
