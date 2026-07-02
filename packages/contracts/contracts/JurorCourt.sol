// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IArbitrator} from "./IArbitrator.sol";
import {IArbitrable} from "./IArbitrable.sol";
import {FHE, euint128, externalEuint128} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {BurnerProxy} from "./BurnerProxy.sol";
import {BurnerProxyFactory} from "./BurnerProxyFactory.sol";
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
        // M16.0: the encrypted aggregate counters (`sellerVotesEnc` /
        // `buyerVotesEnc`) were removed. They could never be decrypted (no
        // `allowThis` on the running sums) and trustless finalization derives
        // the tally from the per-juror ballots in `ballotOf` instead.
        // M22.0 (L6): the dead per-dispute juror-count field was removed — it
        // was never written (`finalize` hardcodes the `>= 2` quorum), so it was
        // a latent footgun for the M19 token-pool draft logic.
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

    /// @notice M16.1: per-round vote window in seconds, frozen at deploy time.
    ///         Production default is 24h (game-theory.md §"Court"); the e2e
    ///         stack deploys a short (~30s) window so the full court lifecycle
    ///         — dispute → vote → finalize → appeal → re-vote → fallback —
    ///         runs in real time against live Sepolia (no block-time
    ///         fast-forward there). Both `createDispute` and `appeal` set
    ///         `voteDeadline = block.timestamp + voteWindow`.
    uint64 public immutable voteWindow;

    /// @notice One vote per voter per dispute per round. SR5 makes the
    ///         mapping round-aware so appeals reuse the disputeId and
    ///         `castVote` resets organically when `appealRound` increments.
    mapping(uint256 disputeId => mapping(uint8 round => mapping(address voter => bool)))
        public hasVoted;

    /// @notice M16.0: per-juror, per-round encrypted ballot. The v1 voter set
    ///         `{admin, ai1, ai2}` is fixed before any dispute opens, so each
    ///         round has exactly three slots. Slots are initialised to a
    ///         trivial encrypted zero (with persistent `allowThis`) at
    ///         `createDispute` / `appeal` time so a non-voter's slot decodes as
    ///         "no vote" (0) and every slot is a valid handle to mark publicly
    ///         decryptable at finalize. `castVote` overwrites the caller's slot
    ///         with their real ballot (1 = seller, 2 = buyer).
    mapping(uint256 disputeId => mapping(uint8 round => mapping(address juror => euint128)))
        public ballotOf;

    /// @notice M16.0: set once the round's three ballots have been marked
    ///         publicly decryptable (all-voted trigger in `castVote`, or the
    ///         window-close `requestFinalize`). `finalize` requires it so the
    ///         KMS-signed tally can only be submitted after the handles are
    ///         actually decryptable. Round-aware: each appeal round re-arms.
    mapping(uint256 disputeId => mapping(uint8 round => bool)) public decryptionPending;

    /// @notice Registry resolving a burner EOA to the wallet that authorised
    ///         it. M4: `castVote` consults this to identify the underlying
    ///         juror wallet behind a calling `BurnerProxy`. SR4: the resolved
    ///         wallet must be one of the v1 fast-lane voter set
    ///         `{admin, ai1, ai2}` — `castVote` accepts any of the three
    ///         (a 2-of-3 quorum; see its comment block and the
    ///         `NotAuthorizedVoter` gate), with `ai1`/`ai2` wired one-shot by
    ///         `setAIVoters`. The full juror pool (token-based, drafted by
    ///         stake) replaces this gate as §5 outstanding work (M19+).
    BurnerRegistry public burnerRegistry;

    /// @notice M26.0 (C1): canonical-proxy authenticator for `_resolveWallet`.
    ///         Without it, any contract returning a juror's burner EOA could
    ///         impersonate that juror and cast their ballot — a full takeover of
    ///         the 2-of-3 fast-lane quorum. `predictProxyAddress(burnerEOA)` is
    ///         the deterministic CREATE2 address the canonical `BurnerProxy`
    ///         must live at; gating `msg.sender` against it rejects any
    ///         non-canonical caller. Wired one-shot by `setBurnerProxyFactory`
    ///         (admin-gated, mirroring `setBurnerRegistry`), appended at the END
    ///         of storage to preserve the existing layout.
    BurnerProxyFactory public burnerProxyFactory;

    /// @notice M26.1 (Finding 2): the sole authorised arbitrable — the
    ///         `FHEListingsGate` that mints disputes via `raiseDispute`.
    ///         `createDispute` was unauthenticated, letting anyone mint a
    ///         dispute and spoof `d.arbitrable = msg.sender` (griefing /
    ///         `nextDisputeId` bloat). Gating `createDispute` on this slot
    ///         mirrors the `OnlyArbitrable` guard already on `appeal`. Wired
    ///         one-shot by `setArbitrable` (admin-gated, mirroring
    ///         `setBurnerProxyFactory`), appended at the END of storage — after
    ///         `burnerProxyFactory`; everything below is immutable/constant, so
    ///         the slot layout is preserved. NB: contract-level, distinct from
    ///         the per-dispute `Dispute.arbitrable` field.
    IArbitrable public arbitrable;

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
    /// @notice M26.0 (C1): reverted by `setBurnerProxyFactory` once the factory
    ///         pointer is wired. One-shot for the same reason as
    ///         `RegistryAlreadySet` — the factory is the `_resolveWallet` auth
    ///         anchor; a hot swap would re-point the canonical-proxy gate.
    error FactoryAlreadySet();
    /// @notice M26.0 (C1): reverted by `setBurnerProxyFactory` on a zero
    ///         address — the factory is mandatory for the canonical-proxy gate.
    error InvalidBurnerProxyFactory();
    /// @notice M26.1 (Finding 2): reverted by `setArbitrable` once the
    ///         arbitrable pointer is wired. One-shot for the same reason as
    ///         `RegistryAlreadySet` — a hot swap would re-point the
    ///         `createDispute` auth gate to an attacker-chosen arbitrable.
    error ArbitrableAlreadySet();
    /// @notice M26.1 (Finding 2): reverted by `setArbitrable` on a zero
    ///         address — the arbitrable is mandatory for the `createDispute` gate.
    error InvalidArbitrable();
    /// @notice M26.1 (L1): reverted by the `payable` `createDispute` / `appeal`
    ///         when ETH is attached. The court is not a fund custodian (the gate
    ///         is) and neither fn has a withdrawal path, so any attached ETH
    ///         would be permanently trapped — reject it at the door.
    error UnexpectedETH();
    /// @notice M26.0 (C1): reverted by `_resolveWallet` when `msg.sender` is not
    ///         the canonical `BurnerProxy` for the burner it self-reports
    ///         (`msg.sender != burnerProxyFactory.predictProxyAddress(burner())`).
    ///         Closes the juror-impersonation hole — any contract could
    ///         otherwise return a juror's burner EOA and seize the 2-of-3 quorum.
    error NotCanonicalProxy();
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
    /// @notice M16.0: reverted by `createDispute` when the v1 voter set has
    ///         not been wired yet (`setAIVoters` un-called). The three ballot
    ///         slots are keyed by `{admin, ai1, ai2}`, so opening a dispute
    ///         before the voters exist would alias the two unset slots to
    ///         `address(0)` and break the fixed 3-slot finalize decode.
    error VotersNotSet();
    /// @notice M16.0: reverted by `finalize` when the round's ballots have not
    ///         been marked publicly decryptable yet (neither the all-voted
    ///         trigger nor `requestFinalize` has run). Submitting a tally
    ///         before the handles are decryptable is meaningless.
    error NotMarkedForDecryption();

    // B0 court-progress events (B3 reads these for the live dispute/appeal UI).

    /// @notice A v1 fast-lane voter cast their (encrypted) ballot. Emits only
    ///         the voter identity + round — NEVER the vote direction, which
    ///         stays FHE-encrypted.
    event JurorVoted(uint256 indexed disputeID, address indexed juror, uint8 round);
    /// @notice A dispute round was tallied. `ruling`: 1 = seller-wins, 2 =
    ///         buyer-wins, 0 = no-majority. `round` is the appeal round decided.
    event RulingExecuted(uint256 indexed disputeID, uint256 ruling, uint8 round);
    /// @notice M16.0: a round's three ballots are now publicly decryptable, so
    ///         anyone can fetch the KMS-signed public decryption and call
    ///         `finalize`. Emitted by the all-voted trigger in `castVote` and
    ///         by the window-close `requestFinalize`. A keeper / the frontend
    ///         watches this to drive permissionless finalization.
    event FinalizationReady(uint256 indexed disputeID, uint8 round);

    /// @param _voteWindow M16.1: per-round vote window in seconds. Production
    ///        default 24h; e2e short-window stack passes ~30s.
    constructor(uint64 _voteWindow) {
        admin = msg.sender;
        voteWindow = _voteWindow;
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

    /// @notice M26.0 (C1): wire the `BurnerProxyFactory` that `_resolveWallet`
    ///         uses to authenticate the calling proxy as canonical. Admin-gated
    ///         and ONE-SHOT — subsequent calls revert `FactoryAlreadySet`,
    ///         mirroring `setBurnerRegistry`. The factory address is part of
    ///         every proxy's CREATE2 prediction, so it is the non-upgradeable
    ///         auth anchor; a hot swap would re-point the canonical-proxy gate.
    /// @param  _factory The deployed `BurnerProxyFactory` singleton.
    function setBurnerProxyFactory(address _factory) external {
        if (msg.sender != admin) revert OnlyAdmin();
        if (address(burnerProxyFactory) != address(0)) revert FactoryAlreadySet();
        if (_factory == address(0)) revert InvalidBurnerProxyFactory();
        burnerProxyFactory = BurnerProxyFactory(_factory);
    }

    /// @notice M26.1 (Finding 2): wire the sole authorised arbitrable — the
    ///         `FHEListingsGate` — that `createDispute` checks `msg.sender`
    ///         against. Admin-gated and ONE-SHOT — subsequent calls revert
    ///         `ArbitrableAlreadySet`, mirroring `setBurnerProxyFactory`. The
    ///         reverse of the gate's `setArbitrator(court)` wiring; without it
    ///         `raiseDispute → createDispute` reverts `OnlyArbitrable`.
    /// @param  _arbitrable The deployed `FHEListingsGate` singleton.
    function setArbitrable(address _arbitrable) external {
        if (msg.sender != admin) revert OnlyAdmin();
        if (address(arbitrable) != address(0)) revert ArbitrableAlreadySet();
        if (_arbitrable == address(0)) revert InvalidArbitrable();
        arbitrable = IArbitrable(_arbitrable);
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
        // M26.1 (Finding 2): gate to the one wired arbitrable (the gate),
        // mirroring `appeal`'s `OnlyArbitrable` check. Pre-fix anyone could mint
        // a dispute and spoof `d.arbitrable = msg.sender` (griefing /
        // `nextDisputeId` bloat). `d.arbitrable = msg.sender` below is now
        // provably the wired arbitrable.
        if (msg.sender != address(arbitrable)) revert OnlyArbitrable();
        // M26.1 (L1): the court holds no escrow funds and has no withdrawal
        // path — reject stray ETH so a vestigial `d.fee` can never trap value.
        if (msg.value != 0) revert UnexpectedETH();
        // SR4: decode the (courtCostWei, tier) bundle and reject non-Small
        // tiers at the door so finalization never operates on a tier the v1
        // quorum can't service. SR5: also seal courtCostWei onto the Dispute
        // so `appealCost` is self-contained.
        (uint256 courtCostWei, CourtTier tier) = abi.decode(_extraData, (uint256, CourtTier));
        if (tier != CourtTier.Small) revert UnsupportedTierInV1();
        // M16.0: the fixed 3-slot ballot design keys on `{admin, ai1, ai2}`.
        // Refuse to open a dispute until both AI voters are wired, otherwise
        // the two unset slots would alias to `address(0)`.
        if (ai1 == address(0) || ai2 == address(0)) revert VotersNotSet();

        disputeID = nextDisputeId++;
        Dispute storage d = disputes[disputeID];
        d.arbitrable = IArbitrable(msg.sender);
        d.choices = _choices;
        d.fee = msg.value;
        d.status = DisputeStatus.Waiting;
        // M16.1: deploy-configurable vote window (production default 24h).
        d.voteDeadline = block.timestamp + voteWindow;
        d.tier = tier;
        d.snapshotCourtCostWei = uint128(courtCostWei);

        // M16.0: seed the round-0 ballots with trivial encrypted zeros so
        // every slot is a valid, contract-owned handle at finalize.
        _initBallots(disputeID, 0);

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

        uint8 round = d.appealRound;
        hasVoted[disputeID][round][wallet] = true;
        emit JurorVoted(disputeID, wallet, round);

        // FHE vote: 1 = seller wins, 2 = buyer wins. M16.0 stores the ballot
        // per-juror instead of folding it into an (undecryptable) aggregate.
        euint128 encryptedVote = FHE.fromExternal(inputKeyCt, inputProof);

        // Persist the ballot and scope its ACL: `allowThis` so the contract
        // can mark it publicly decryptable at finalize; `allow(_, wallet)` so
        // the juror can verify their own vote on any device the wallet signs
        // from (M4).
        ballotOf[disputeID][round][wallet] = encryptedVote;
        FHE.allowThis(encryptedVote);
        FHE.allow(encryptedVote, wallet);

        d.votesCast += 1;

        // Early trigger: once all three v1 jurors have voted, mark the round
        // decryptable in this same tx so finalization need not wait for the
        // window to close.
        if (d.votesCast == 3) {
            _markDecryptable(disputeID, round);
        }
    }

    /// @notice Resolve the wallet that owns the burner controlling
    ///         `msg.sender` (a `BurnerProxy`). Reverts with
    ///         `BurnerNotRegistered` if the registry is unset or the burner
    ///         has no recorded owner, and with `NotCanonicalProxy` (M26.0,
    ///         C1) if `msg.sender` is not the factory's canonical proxy for
    ///         the burner it self-reports; a non-proxy caller reverts on the
    ///         `burner()` call itself.
    /// @return wallet The wallet authorised at registry time.
    function _resolveWallet() internal view returns (address wallet) {
        BurnerRegistry registry = burnerRegistry;
        if (address(registry) == address(0)) revert BurnerNotRegistered();
        address burnerEOA = BurnerProxy(payable(msg.sender)).burner();
        // M26.0 (C1): authenticate the caller as the CANONICAL proxy for the
        // burner it self-reports. Without this, any contract returning a
        // juror's burner EOA seizes that juror's ballot (2-of-3 quorum takeover).
        if (msg.sender != burnerProxyFactory.predictProxyAddress(burnerEOA))
            revert NotCanonicalProxy();
        wallet = registry.burnerOwner(burnerEOA);
        if (wallet == address(0)) revert BurnerNotRegistered();
    }

    /// @notice M16.0: initialise a round's three ballot slots to DISTINCT
    ///         "no vote" placeholders with persistent contract ACL. Called for
    ///         round 0 at `createDispute` and for each new round at `appeal`.
    ///         A juror who never votes keeps their placeholder, which tallies
    ///         as an abstention.
    /// @dev    The placeholders MUST be distinct per slot: FHEVM derives a
    ///         trivial ciphertext's handle deterministically from its
    ///         plaintext, and public decryption rejects a handle list that
    ///         contains duplicates. A shared zero would hand `finalize` three
    ///         identical handles whenever ≥2 jurors abstain (e.g. a 0-vote
    ///         dispute), failing KMS verification. We use a high reserved band
    ///         (`type(uint128).max - slot`): never equal to a real ballot
    ///         value (1 = seller / 2 = buyer), and a real ballot is an input
    ///         ciphertext so it never collides with a trivial placeholder by
    ///         handle either.
    function _initBallots(uint256 disputeID, uint8 round) internal {
        ballotOf[disputeID][round][admin] = _noVoteBallot(0);
        ballotOf[disputeID][round][ai1] = _noVoteBallot(1);
        ballotOf[disputeID][round][ai2] = _noVoteBallot(2);
    }

    /// @notice M16.0: build a distinct, contract-owned "no vote" placeholder
    ///         ballot for slot `slot` (0/1/2). See `_initBallots` for why the
    ///         per-slot offset is required.
    function _noVoteBallot(uint128 slot) internal returns (euint128 placeholder) {
        placeholder = FHE.asEuint128(type(uint128).max - slot);
        FHE.allowThis(placeholder);
    }

    /// @notice M16.0: mark the round's three ballots publicly decryptable and
    ///         flag the round ready for `finalize`. Idempotent — invoked by the
    ///         all-voted trigger in `castVote` and (defensively re-invoked) by
    ///         the window-close `requestFinalize`.
    function _markDecryptable(uint256 disputeID, uint8 round) internal {
        FHE.makePubliclyDecryptable(ballotOf[disputeID][round][admin]);
        FHE.makePubliclyDecryptable(ballotOf[disputeID][round][ai1]);
        FHE.makePubliclyDecryptable(ballotOf[disputeID][round][ai2]);
        decryptionPending[disputeID][round] = true;
        emit FinalizationReady(disputeID, round);
    }

    /// @notice M16.0 (permissionless): when the vote window has closed without
    ///         all three jurors voting, anyone may mark the round's ballots
    ///         publicly decryptable so `finalize` can proceed. The all-voted
    ///         path already marks inside `castVote`; this is the window-close
    ///         path. Re-marking an already-marked round is a harmless no-op.
    /// @param disputeID The dispute whose current round is being finalised.
    function requestFinalize(uint256 disputeID) external {
        Dispute storage d = disputes[disputeID];
        if (d.status != DisputeStatus.Waiting) revert AlreadyResolved();
        if (block.timestamp <= d.voteDeadline) revert VotingNotEnded();
        _markDecryptable(disputeID, d.appealRound);
    }

    /// @notice M16.0 (permissionless) — replaces the admin-gated
    ///         `executeRuling`. Submits the KMS-signed public decryption of the
    ///         round's three ballots; `FHE.checkSignatures` is the trust anchor
    ///         that replaces `msg.sender == admin`. Applies the unchanged 2-of-3
    ///         quorum and fires the `rule()` callback. The installed Zama FHE
    ///         Solidity lib (v0.11.1) exposes no on-chain decryption oracle, so
    ///         the off-chain `publicDecrypt` + on-chain signature check is the
    ///         only trustless decryption model available.
    /// @param disputeID       The dispute being finalised (its current round).
    /// @param cleartexts      ABI-encoded `(uint256,uint256,uint256)` — the
    ///                        decrypted ballots for `{admin, ai1, ai2}` in that
    ///                        fixed order.
    /// @param decryptionProof The KMS public-decryption proof over the ordered
    ///                        ballot handle list.
    function finalize(
        uint256 disputeID,
        bytes calldata cleartexts,
        bytes calldata decryptionProof
    ) external nonReentrant {
        Dispute storage d = disputes[disputeID];
        if (d.status != DisputeStatus.Waiting) revert AlreadyResolved();
        uint8 round = d.appealRound;
        if (!decryptionPending[disputeID][round]) revert NotMarkedForDecryption();

        // Rebuild the ordered handle list and verify the KMS signatures over
        // the supplied cleartexts. Reverts on any non-KMS-signed payload —
        // this is what makes finalization trustless rather than admin-gated.
        bytes32[] memory handles = new bytes32[](3);
        handles[0] = euint128.unwrap(ballotOf[disputeID][round][admin]);
        handles[1] = euint128.unwrap(ballotOf[disputeID][round][ai1]);
        handles[2] = euint128.unwrap(ballotOf[disputeID][round][ai2]);
        FHE.checkSignatures(handles, cleartexts, decryptionProof);

        // Fixed 3-tuple decode — the static decode the 3-slot design buys us.
        (uint256 vAdmin, uint256 vAi1, uint256 vAi2) = abi.decode(
            cleartexts,
            (uint256, uint256, uint256)
        );

        // SR4 2-of-3 quorum (unchanged from executeRuling): a side wins on ≥2
        // same-side ballots; anything else (split, abstentions, or a ballot
        // that is neither 1 nor 2) is no-majority (`_ruling = 0`), routing the
        // escrow into `AwaitingRetrial` for SR5's appeal path. Medium/Large
        // tiers derive their threshold from juror count in M19+; v1 only
        // services `Small`, so a literal `>= 2` is correct.
        uint256 sellerVotes = (vAdmin == 1 ? 1 : 0) + (vAi1 == 1 ? 1 : 0) + (vAi2 == 1 ? 1 : 0);
        uint256 buyerVotes = (vAdmin == 2 ? 1 : 0) + (vAi1 == 2 ? 1 : 0) + (vAi2 == 2 ? 1 : 0);

        uint256 winningRuling;
        if (sellerVotes >= 2) {
            winningRuling = 1; // Seller
        } else if (buyerVotes >= 2) {
            winningRuling = 2; // Buyer
        } else {
            winningRuling = 0; // No majority
        }

        d.status = DisputeStatus.Solved;
        d.finalRuling = winningRuling;

        // SR5: record the per-juror payout directions round-indexed (replacing
        // the admin-supplied votedSeller[]/votedBuyer[] arrays) so
        // `getJurorPayoutData` is unchanged downstream.
        _recordVoter(disputeID, round, admin, vAdmin);
        _recordVoter(disputeID, round, ai1, vAi1);
        _recordVoter(disputeID, round, ai2, vAi2);

        // M21.1: persist this round's ruling (+1 sentinel) so the frontend can
        // read per-round history; `d.finalRuling` is overwritten each round.
        roundRuling[disputeID][round] = winningRuling + 1;

        emit RulingExecuted(disputeID, winningRuling, round);

        // Callback to Escrow — verbatim from the old executeRuling. Only the
        // authorization changed (KMS signature, not admin), not what `rule()`
        // receives.
        d.arbitrable.rule(disputeID, winningRuling);
    }

    /// @notice M16.0 helper: record a decoded ballot direction into the
    ///         round-indexed payout ledgers iff it is a real vote (1 = seller,
    ///         2 = buyer). Abstentions / malformed ballots (anything else) are
    ///         skipped, mirroring the old executeRuling which only pushed the
    ///         explicit `votedSeller[]` / `votedBuyer[]` entries.
    function _recordVoter(uint256 disputeID, uint8 round, address juror, uint256 vote) internal {
        if (vote != 1 && vote != 2) return;
        disputeJurors[disputeID][round][juror] = vote;
        disputeVoters[disputeID][round].push(juror);
    }

    mapping(uint256 disputeId => mapping(uint8 round => mapping(address voter => uint256 side)))
        public disputeJurors;
    mapping(uint256 disputeId => mapping(uint8 round => address[])) public disputeVoters;
    /// @notice M21.1: per-round winning ruling, stored as `ruling + 1` (sentinel
    ///         because ruling 0 = "no majority" is a real, distinguishable
    ///         outcome). Backs the frontend per-round ruling-history read (M21.2
    ///         site 5); `d.finalRuling` only retains the latest round's value.
    mapping(uint256 disputeId => mapping(uint8 round => uint256 rulingPlusOne)) public roundRuling;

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
        // M26.1 (L1): reject stray ETH — the court is not a fund custodian and
        // `appeal` has no withdrawal path (the appellant's stake stays in the
        // gate). The gate calls this with no value; a direct caller attaching
        // ETH would lose it.
        if (msg.value != 0) revert UnexpectedETH();
        if (d.appealRound >= 2) revert AppealRoundsExhausted();
        CourtTier newTier = abi.decode(_extraData, (CourtTier));
        if (newTier != CourtTier.Small) revert UnsupportedTierInV1();

        d.appealRound += 1;
        d.status = DisputeStatus.Waiting;
        d.finalRuling = 0;
        // M16.1: same deploy-configurable vote window as the original round.
        d.voteDeadline = block.timestamp + voteWindow;
        d.votesCast = 0;
        // M16.0: arm a fresh set of round ballots. The prior round's slots and
        // `decryptionPending` flag remain in storage but are never read again —
        // every ballot/tally read keys on the current `appealRound`.
        _initBallots(_disputeID, d.appealRound);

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
