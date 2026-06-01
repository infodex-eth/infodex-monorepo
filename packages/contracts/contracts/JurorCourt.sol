// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import {IArbitrator} from "./IArbitrator.sol";
import {IArbitrable} from "./IArbitrable.sol";
import {FHE, euint128, ebool, externalEuint128} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {BurnerProxy} from "./BurnerProxy.sol";
import {BurnerRegistry} from "./BurnerRegistry.sol";

contract JurorCourt is IArbitrator, ZamaEthereumConfig, ReentrancyGuardTransient {
    /// @notice Court tier picked by the buyer at `raiseDispute` time (and by
    ///         the appellant on appeal, see SR5). v1 only accepts `Small`;
    ///         `Medium` / `Large` are ABI-prepped and unlocked alongside the
    ///         token-based juror pool (M19+). See game-theory.md §"Court
    ///         tiers".
    enum CourtTier {
        Small,
        Medium,
        Large
    }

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
        CourtTier tier;
        // SR5: 0 = original verdict, 1 = first appeal, 2 = second appeal.
        // A third appeal attempt reverts `AppealRoundsExhausted`.
        uint8 appealRound;
        // SR5: snapshot of the wei-denominated court cost decoded out of the
        // create-time extraData. `appealCost` uses this to compute the
        // round-doubled stake without re-passing the cost in the appeal call.
        uint128 snapshotCourtCostWei;
    }

    mapping(uint256 => Dispute) public disputes;
    uint256 public nextDisputeId;

    // Platform AI Oracle / Admin setup for initial phase
    address public admin;

    /// @notice The two automated AI oracle voters that complete the v1
    ///         fast-lane voter set `{admin, ai1, ai2}`. Wired post-deploy via
    ///         `setAIVoters` (one-shot, symmetric to `setBurnerRegistry`).
    address public ai1;
    address public ai2;

    /// @notice One vote per voter per dispute per round. SR5 makes the
    ///         mapping round-aware so appeals reuse the disputeId and
    ///         `castVote` resets organically when `appealRound` increments.
    mapping(uint256 disputeId => mapping(uint8 round => mapping(address voter => bool)))
        public hasVoted;

    /// @notice Registry resolving a burner EOA to the wallet that authorised
    ///         it. M4: `castVote` consults this to identify the underlying
    ///         juror wallet behind a calling `BurnerProxy`. The full juror
    ///         pool (token-based, drafted by stake) is still §5 outstanding
    ///         work — until that lands, the resolved wallet is required to
    ///         equal `admin`, which preserves the current admin-only
    ///         invariant while making the contract coherent with the
    ///         burner-routed publish/vote flow.
    BurnerRegistry public burnerRegistry;

    // --- Errors ---
    error InsufficientFee();
    error OnlyAdmin();
    error VotingEnded();
    error NotInVotingPhase();
    error AlreadyResolved();
    error VotingNotEnded();
    /// @notice Reverted when `appeal` is called by anything other than the
    ///         arbitrable contract that owns the dispute. The arbitrable
    ///         (FHEListingsGate) is the only caller authorised to bump
    ///         `appealRound`; direct calls from EOAs / other contracts
    ///         could otherwise reset the voter state mid-window.
    error OnlyArbitrable();
    /// @notice Reverted when a 3rd appeal attempt is made on a dispute.
    ///         Game-theory.md §"Appeals" caps appeals at 2 rounds.
    error AppealRoundsExhausted();
    /// @notice Reverted when `castVote` cannot resolve a wallet for the
    ///         calling `BurnerProxy` — either no registry is wired up, the
    ///         caller is not a `BurnerProxy`, or its burner was never
    ///         registered. M4: the resolver is mandatory.
    error BurnerNotRegistered();
    /// @notice Reverted when the admin attempts to wire a zero address as
    ///         the burner registry.
    error InvalidBurnerRegistry();
    /// @notice Reverted when `setBurnerRegistry` is called after the registry
    ///         is already set. Pinning the registry pointer is the
    ///         non-upgradeable anchor that protects the FHE ACL recipient
    ///         from a compromised admin key.
    error RegistryAlreadySet();
    /// @notice Reverted by `arbitrationCost` / `createDispute` when extraData
    ///         carries a `CourtTier` other than `Small`. v1 only routes the
    ///         fast-lane; `Medium` / `Large` unlock with the juror pool in
    ///         M19+. See game-theory.md §"Court tiers".
    error UnsupportedTierInV1();
    /// @notice Reverted by `castVote` when the resolved wallet is not one of
    ///         the v1 fast-lane voters (`{admin, ai1, ai2}`).
    error NotAuthorizedVoter();
    /// @notice Reverted by `castVote` when the same voter wallet tries to
    ///         cast a second vote on the same dispute. One-vote-per-voter is
    ///         the v1 quorum prerequisite.
    error AlreadyVoted();
    /// @notice Reverted when `setAIVoters` is called after the voters are
    ///         already set. One-shot, symmetric to `setBurnerRegistry` —
    ///         hot-swapping the voter set after disputes are open would let a
    ///         compromised admin redirect the 2-of-3 quorum.
    error VotersAlreadySet();
    /// @notice Reverted when `setAIVoters` is called with a zero address for
    ///         either voter slot.
    error InvalidAIVoters();

    // B0 court-progress events (B3 reads these for the live dispute/appeal UI).

    /// @notice A v1 fast-lane voter cast their (encrypted) ballot. Emits only
    ///         the voter identity + round — NEVER the vote direction, which
    ///         stays FHE-encrypted.
    event JurorVoted(uint256 indexed disputeID, address indexed juror, uint8 round);
    /// @notice A dispute round was tallied. `ruling`: 1 = seller-wins, 2 =
    ///         buyer-wins, 0 = no-majority. `round` is the appeal round decided.
    event RulingExecuted(uint256 indexed disputeID, uint256 ruling, uint8 round);

    constructor() {
        admin = msg.sender;
    }

    /// @notice Wire the `BurnerRegistry` consulted by `castVote` to resolve
    ///         the juror wallet behind a calling `BurnerProxy`. Admin-gated
    ///         and ONE-SHOT — subsequent calls revert with
    ///         `RegistryAlreadySet`. Hot-swapping the registry is total
    ///         privacy compromise.
    /// @param  _registry The deployed `BurnerRegistry` singleton.
    function setBurnerRegistry(address _registry) external {
        if (msg.sender != admin) revert OnlyAdmin();
        if (address(burnerRegistry) != address(0)) revert RegistryAlreadySet();
        if (_registry == address(0)) revert InvalidBurnerRegistry();
        burnerRegistry = BurnerRegistry(_registry);
    }

    /// @notice Wire the two automated AI oracle voters that complete the v1
    ///         fast-lane voter set `{admin, ai1, ai2}`. Admin-gated and
    ///         ONE-SHOT — subsequent calls revert with `VotersAlreadySet`.
    ///         Symmetric to `setBurnerRegistry`: hot-swapping the voter set
    ///         after disputes are open would let a compromised admin
    ///         redirect the 2-of-3 quorum.
    /// @param  _ai1 The first AI oracle EOA.
    /// @param  _ai2 The second AI oracle EOA.
    function setAIVoters(address _ai1, address _ai2) external {
        if (msg.sender != admin) revert OnlyAdmin();
        if (ai1 != address(0) || ai2 != address(0)) revert VotersAlreadySet();
        if (_ai1 == address(0) || _ai2 == address(0)) revert InvalidAIVoters();
        ai1 = _ai1;
        ai2 = _ai2;
    }

    /// @notice ERC-792 cost estimator. Post-SR4 the extraData blob carries
    ///         `(uint256 courtCostWei, CourtTier tier)`: the wei-denominated
    ///         court cost sealed onto the listing at create time
    ///         (STAKE_REDESIGN_SPEC.md §3.3.3 option (a)) plus the buyer's
    ///         chosen tier. v1 reverts `UnsupportedTierInV1` on anything
    ///         other than `Small` — `Medium` / `Large` arrive with the juror
    ///         pool (M19+).
    function arbitrationCost(
        bytes calldata _extraData
    ) public pure override returns (uint256 cost) {
        if (_extraData.length == 0) return 0;
        (uint256 courtCostWei, CourtTier tier) = abi.decode(_extraData, (uint256, CourtTier));
        if (tier != CourtTier.Small) revert UnsupportedTierInV1();
        return courtCostWei;
    }

    function createDispute(
        uint256 _choices,
        bytes calldata _extraData
    ) external payable override returns (uint256 disputeID) {
        // SR4: decode the (courtCostWei, tier) bundle and reject non-Small
        // tiers at the door so a downstream `executeRuling` never operates on
        // a tier the v1 quorum can't service. SR5: also seal courtCostWei
        // onto the Dispute so `appealCost` is self-contained.
        (uint256 courtCostWei, CourtTier tier) = abi.decode(_extraData, (uint256, CourtTier));
        if (tier != CourtTier.Small) revert UnsupportedTierInV1();

        disputeID = nextDisputeId++;
        Dispute storage d = disputes[disputeID];
        d.arbitrable = IArbitrable(msg.sender);
        d.choices = _choices;
        d.fee = msg.value;
        d.status = DisputeStatus.Waiting;
        // game-theory.md §"Court tiers": v1 voteWindow = 24h.
        d.voteDeadline = block.timestamp + 24 hours;
        d.tier = tier;
        d.snapshotCourtCostWei = uint128(courtCostWei);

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
        // M4: resolve the underlying juror wallet behind the calling
        // `BurnerProxy`. SR4: the v1 fast-lane voter set is
        // `{admin, ai1, ai2}` — `castVote` accepts any of the three (one
        // vote each per dispute, per round). The token-based juror pool
        // replaces this gate in M19+. SR5: the per-voter ledger is round-
        // indexed so appeals reuse the disputeId without manual clearing.
        address wallet = _resolveWallet();
        if (wallet != admin && wallet != ai1 && wallet != ai2) revert NotAuthorizedVoter();

        Dispute storage d = disputes[disputeID];
        if (hasVoted[disputeID][d.appealRound][wallet]) revert AlreadyVoted();
        if (block.timestamp > d.voteDeadline) revert VotingEnded();
        if (d.status != DisputeStatus.Waiting) revert NotInVotingPhase();

        hasVoted[disputeID][d.appealRound][wallet] = true;
        emit JurorVoted(disputeID, wallet, d.appealRound);

        // FHE Vote Casting
        // Vote = 1 (Seller Wins), Vote = 2 (Buyer Wins)
        euint128 encryptedVote = FHE.fromExternal(inputKeyCt, inputProof);

        // Ensure standard FHE capability scoping
        FHE.allowThis(encryptedVote);
        // M4: grant ACL to the resolved juror wallet so the juror can verify
        // their own vote on any device the wallet signs from.
        FHE.allow(encryptedVote, wallet);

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

    /// @notice Resolve the wallet that owns the burner controlling
    ///         `msg.sender` (a `BurnerProxy`). Reverts with
    ///         `BurnerNotRegistered` if the registry is unset, the caller is
    ///         not a proxy, or its burner has no recorded owner.
    /// @return wallet The wallet authorised at registry time.
    function _resolveWallet() internal view returns (address wallet) {
        BurnerRegistry registry = burnerRegistry;
        if (address(registry) == address(0)) revert BurnerNotRegistered();
        address burnerEOA = BurnerProxy(payable(msg.sender)).burner();
        wallet = registry.burnerOwner(burnerEOA);
        if (wallet == address(0)) revert BurnerNotRegistered();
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

        // SR4: 2-of-3 quorum (v1-specific). game-theory.md §"Court tiers":
        // a ruling is decided when ≥2 voters agree on the same side; any
        // other outcome — split or abstentions that prevent 2 same-side
        // votes — lands as no-majority (`_ruling = 0`), which routes the
        // escrow into `AwaitingRetrial` so SR5's appeal path can pick it up.
        // Medium/Large tiers derive their threshold from juror count in
        // M19+; v1 only services `Small`, so a literal `>= 2` is correct.
        uint256 winningRuling;
        if (_decryptedSellerVotes >= 2) {
            winningRuling = 1; // Seller
        } else if (_decryptedBuyerVotes >= 2) {
            winningRuling = 2; // Buyer
        } else {
            winningRuling = 0; // No majority
        }

        d.finalRuling = winningRuling;

        // SR5: store juror payout data round-indexed so `getJurorPayoutData`
        // returns the final round's majority/minority after appeals (earlier
        // rounds' voters don't leak into the appealed-round payout).
        uint8 round = d.appealRound;
        for (uint i = 0; i < _votedSeller.length; i++) {
            disputeJurors[disputeID][round][_votedSeller[i]] = 1;
            disputeVoters[disputeID][round].push(_votedSeller[i]);
        }
        for (uint i = 0; i < _votedBuyer.length; i++) {
            disputeJurors[disputeID][round][_votedBuyer[i]] = 2;
            disputeVoters[disputeID][round].push(_votedBuyer[i]);
        }

        emit RulingExecuted(disputeID, winningRuling, round);

        // Callback to Escrow
        d.arbitrable.rule(disputeID, winningRuling);
    }

    mapping(uint256 disputeId => mapping(uint8 round => mapping(address voter => uint256 side)))
        public disputeJurors;
    mapping(uint256 disputeId => mapping(uint8 round => address[])) public disputeVoters;

    function getJurorPayoutData(
        uint256 disputeID
    ) external view returns (address[] memory majority, address[] memory minority) {
        Dispute storage d = disputes[disputeID];
        uint256 winningRuling = d.finalRuling;
        uint8 round = d.appealRound;

        address[] memory voters = disputeVoters[disputeID][round];

        uint256 majorityCount;
        uint256 minorityCount;
        for (uint i = 0; i < voters.length; i++) {
            if (disputeJurors[disputeID][round][voters[i]] == winningRuling) majorityCount++;
            else if (disputeJurors[disputeID][round][voters[i]] != 0) minorityCount++;
        }

        majority = new address[](majorityCount);
        minority = new address[](minorityCount);

        uint256 majIdx;
        uint256 minIdx;
        for (uint i = 0; i < voters.length; i++) {
            uint256 vote = disputeJurors[disputeID][round][voters[i]];
            if (vote == winningRuling) majority[majIdx++] = voters[i];
            else if (vote != 0) minority[minIdx++] = voters[i];
        }
    }

    // ---- ERC-792 Appeal ----

    /// @notice Bump `appealRound` and reset vote state so the v1 fast-lane
    ///         voter set can re-vote within a fresh 24h window. Only the
    ///         arbitrable contract that owns the dispute (the gate) may
    ///         call this — the gate is the bookkeeper for appellant
    ///         eligibility (loser-only for majority, buyer-only for tie),
    ///         contingent contribution accounting, and the per-round
    ///         `appealCost`. The 2-round cap is enforced here as a
    ///         defense-in-depth backstop. SR5: extraData carries the
    ///         appellant-chosen tier; v1 only accepts `Small` (cross-tier
    ///         escalation is M19+).
    /// @param _disputeID The dispute being appealed.
    function appeal(uint256 _disputeID, bytes calldata _extraData) external payable override {
        Dispute storage d = disputes[_disputeID];
        if (msg.sender != address(d.arbitrable)) revert OnlyArbitrable();
        if (d.appealRound >= 2) revert AppealRoundsExhausted();
        CourtTier newTier = abi.decode(_extraData, (CourtTier));
        if (newTier != CourtTier.Small) revert UnsupportedTierInV1();

        d.appealRound += 1;
        d.status = DisputeStatus.Waiting;
        d.finalRuling = 0;
        d.voteDeadline = block.timestamp + 24 hours;
        d.votesCast = 0;
        d.sellerVotesEnc = FHE.asEuint128(0);
        d.buyerVotesEnc = FHE.asEuint128(0);

        emit AppealDecision(_disputeID, d.arbitrable);
    }

    /// @notice Returns the wei-denominated stake the next appellant must
    ///         attach. `2 × snapshotCourtCostWei` for round-1 majority,
    ///         `4 × snapshotCourtCostWei` for round-2 majority, 0 for the
    ///         buyer-only tie path. Caller (the gate) layers the appellant
    ///         eligibility check on top — this view is shape-only.
    function appealCost(
        uint256 _disputeID,
        bytes calldata
    ) external view override returns (uint256 cost) {
        Dispute storage d = disputes[_disputeID];
        if (d.finalRuling == 0) return 0;
        // appealRound is currently the round just decided; the next appeal
        // bumps it to `appealRound + 1` and the spec scales the stake as
        // `2 ** (next_round) × C`, so for "current = 0" next-cost = 2C, etc.
        return uint256(d.snapshotCourtCostWei) << (uint256(d.appealRound) + 1);
    }

    /// @notice Helper accessor for the appeal-round counter. The default
    ///         public-mapping getter on `disputes` returns the full tuple,
    ///         which the gate would otherwise need to destructure across
    ///         13 fields including FHE-typed slots — this view keeps the
    ///         gate's appeal path readable.
    function getAppealRound(uint256 _disputeID) external view returns (uint8) {
        return disputes[_disputeID].appealRound;
    }

    /// @notice View companion to `currentRuling` that also returns the
    ///         snapshot court cost. Saves the gate a second SLOAD on the
    ///         appeal hot path.
    function getRulingAndCourtCost(
        uint256 _disputeID
    ) external view returns (uint256 ruling, uint128 snapshotCourtCostWei) {
        Dispute storage d = disputes[_disputeID];
        return (d.finalRuling, d.snapshotCourtCostWei);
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
