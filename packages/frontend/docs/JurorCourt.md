# Solidity API

## JurorCourt

### CourtTier

Court tier picked by the buyer at `raiseDispute` time (and by
        the appellant on appeal, see SR5). v1 only accepts `Small`;
        `Medium` / `Large` are ABI-prepped and unlocked alongside the
        token-based juror pool (M19+). See game-theory.md §"Court
        tiers".

```solidity
enum CourtTier {
  Small,
  Medium,
  Large
}
```

### Dispute

```solidity
struct Dispute {
  contract IArbitrable arbitrable;
  uint256 choices;
  uint256 fee;
  uint256 voteDeadline;
  enum IArbitrator.DisputeStatus status;
  uint256 finalRuling;
  uint256 votesCast;
  enum JurorCourt.CourtTier tier;
  uint8 appealRound;
  uint128 snapshotCourtCostWei;
}
```

### disputes

```solidity
mapping(uint256 => struct JurorCourt.Dispute) disputes
```

### nextDisputeId

```solidity
uint256 nextDisputeId
```

### admin

```solidity
address admin
```

### ai1

```solidity
address ai1
```

The two automated AI oracle voters that complete the v1
        fast-lane voter set `{admin, ai1, ai2}`. Wired post-deploy via
        `setAIVoters` (one-shot, symmetric to `setBurnerRegistry`).

### ai2

```solidity
address ai2
```

### voteWindow

```solidity
uint64 voteWindow
```

M16.1: per-round vote window in seconds, frozen at deploy time.
        Production default is 24h (game-theory.md §"Court"); the e2e
        stack deploys a short (~30s) window so the full court lifecycle
        — dispute → vote → finalize → appeal → re-vote → fallback —
        runs in real time against live Sepolia (no block-time
        fast-forward there). Both `createDispute` and `appeal` set
        `voteDeadline = block.timestamp + voteWindow`.

### hasVoted

```solidity
mapping(uint256 => mapping(uint8 => mapping(address => bool))) hasVoted
```

One vote per voter per dispute per round. SR5 makes the
        mapping round-aware so appeals reuse the disputeId and
        `castVote` resets organically when `appealRound` increments.

### ballotOf

```solidity
mapping(uint256 => mapping(uint8 => mapping(address => euint128))) ballotOf
```

M16.0: per-juror, per-round encrypted ballot. The v1 voter set
        `{admin, ai1, ai2}` is fixed before any dispute opens, so each
        round has exactly three slots. Slots are initialised to a
        trivial encrypted zero (with persistent `allowThis`) at
        `createDispute` / `appeal` time so a non-voter's slot decodes as
        "no vote" (0) and every slot is a valid handle to mark publicly
        decryptable at finalize. `castVote` overwrites the caller's slot
        with their real ballot (1 = seller, 2 = buyer).

### decryptionPending

```solidity
mapping(uint256 => mapping(uint8 => bool)) decryptionPending
```

M16.0: set once the round's three ballots have been marked
        publicly decryptable (all-voted trigger in `castVote`, or the
        window-close `requestFinalize`). `finalize` requires it so the
        KMS-signed tally can only be submitted after the handles are
        actually decryptable. Round-aware: each appeal round re-arms.

### burnerRegistry

```solidity
contract BurnerRegistry burnerRegistry
```

Registry resolving a burner EOA to the wallet that authorised
        it. M4: `castVote` consults this to identify the underlying
        juror wallet behind a calling `BurnerProxy`. SR4: the resolved
        wallet must be one of the v1 fast-lane voter set
        `{admin, ai1, ai2}` — `castVote` accepts any of the three
        (a 2-of-3 quorum; see its comment block and the
        `NotAuthorizedVoter` gate), with `ai1`/`ai2` wired one-shot by
        `setAIVoters`. The full juror pool (token-based, drafted by
        stake) replaces this gate as §5 outstanding work (M19+).

### burnerProxyFactory

```solidity
contract BurnerProxyFactory burnerProxyFactory
```

M26.0 (C1): canonical-proxy authenticator for `_resolveWallet`.
        Without it, any contract returning a juror's burner EOA could
        impersonate that juror and cast their ballot — a full takeover of
        the 2-of-3 fast-lane quorum. `predictProxyAddress(burnerEOA)` is
        the deterministic CREATE2 address the canonical `BurnerProxy`
        must live at; gating `msg.sender` against it rejects any
        non-canonical caller. Wired one-shot by `setBurnerProxyFactory`
        (admin-gated, mirroring `setBurnerRegistry`), appended at the END
        of storage to preserve the existing layout.

### arbitrable

```solidity
contract IArbitrable arbitrable
```

M26.1 (Finding 2): the sole authorised arbitrable — the
        `FHEListingsGate` that mints disputes via `raiseDispute`.
        `createDispute` was unauthenticated, letting anyone mint a
        dispute and spoof `d.arbitrable = msg.sender` (griefing /
        `nextDisputeId` bloat). Gating `createDispute` on this slot
        mirrors the `OnlyArbitrable` guard already on `appeal`. Wired
        one-shot by `setArbitrable` (admin-gated, mirroring
        `setBurnerProxyFactory`), appended at the END of storage — after
        `burnerProxyFactory`; everything below is immutable/constant, so
        the slot layout is preserved. NB: contract-level, distinct from
        the per-dispute `Dispute.arbitrable` field.

### InsufficientFee

```solidity
error InsufficientFee()
```

### OnlyAdmin

```solidity
error OnlyAdmin()
```

### VotingEnded

```solidity
error VotingEnded()
```

### NotInVotingPhase

```solidity
error NotInVotingPhase()
```

### AlreadyResolved

```solidity
error AlreadyResolved()
```

### VotingNotEnded

```solidity
error VotingNotEnded()
```

### OnlyArbitrable

```solidity
error OnlyArbitrable()
```

Reverted when `appeal` is called by anything other than the
        arbitrable contract that owns the dispute. The arbitrable
        (FHEListingsGate) is the only caller authorised to bump
        `appealRound`; direct calls from EOAs / other contracts
        could otherwise reset the voter state mid-window.

### AppealRoundsExhausted

```solidity
error AppealRoundsExhausted()
```

Reverted when a 3rd appeal attempt is made on a dispute.
        Game-theory.md §"Appeals" caps appeals at 2 rounds.

### BurnerNotRegistered

```solidity
error BurnerNotRegistered()
```

Reverted when `castVote` cannot resolve a wallet for the
        calling `BurnerProxy` — either no registry is wired up, the
        caller is not a `BurnerProxy`, or its burner was never
        registered. M4: the resolver is mandatory.

### InvalidBurnerRegistry

```solidity
error InvalidBurnerRegistry()
```

Reverted when the admin attempts to wire a zero address as
        the burner registry.

### RegistryAlreadySet

```solidity
error RegistryAlreadySet()
```

Reverted when `setBurnerRegistry` is called after the registry
        is already set. Pinning the registry pointer is the
        non-upgradeable anchor that protects the FHE ACL recipient
        from a compromised admin key.

### FactoryAlreadySet

```solidity
error FactoryAlreadySet()
```

M26.0 (C1): reverted by `setBurnerProxyFactory` once the factory
        pointer is wired. One-shot for the same reason as
        `RegistryAlreadySet` — the factory is the `_resolveWallet` auth
        anchor; a hot swap would re-point the canonical-proxy gate.

### InvalidBurnerProxyFactory

```solidity
error InvalidBurnerProxyFactory()
```

M26.0 (C1): reverted by `setBurnerProxyFactory` on a zero
        address — the factory is mandatory for the canonical-proxy gate.

### ArbitrableAlreadySet

```solidity
error ArbitrableAlreadySet()
```

M26.1 (Finding 2): reverted by `setArbitrable` once the
        arbitrable pointer is wired. One-shot for the same reason as
        `RegistryAlreadySet` — a hot swap would re-point the
        `createDispute` auth gate to an attacker-chosen arbitrable.

### InvalidArbitrable

```solidity
error InvalidArbitrable()
```

M26.1 (Finding 2): reverted by `setArbitrable` on a zero
        address — the arbitrable is mandatory for the `createDispute` gate.

### UnexpectedETH

```solidity
error UnexpectedETH()
```

M26.1 (L1): reverted by the `payable` `createDispute` / `appeal`
        when ETH is attached. The court is not a fund custodian (the gate
        is) and neither fn has a withdrawal path, so any attached ETH
        would be permanently trapped — reject it at the door.

### NotCanonicalProxy

```solidity
error NotCanonicalProxy()
```

M26.0 (C1): reverted by `_resolveWallet` when `msg.sender` is not
        the canonical `BurnerProxy` for the burner it self-reports
        (`msg.sender != burnerProxyFactory.predictProxyAddress(burner())`).
        Closes the juror-impersonation hole — any contract could
        otherwise return a juror's burner EOA and seize the 2-of-3 quorum.

### UnsupportedTierInV1

```solidity
error UnsupportedTierInV1()
```

Reverted by `arbitrationCost` / `createDispute` when extraData
        carries a `CourtTier` other than `Small`. v1 only routes the
        fast-lane; `Medium` / `Large` unlock with the juror pool in
        M19+. See game-theory.md §"Court tiers".

### NotAuthorizedVoter

```solidity
error NotAuthorizedVoter()
```

Reverted by `castVote` when the resolved wallet is not one of
        the v1 fast-lane voters (`{admin, ai1, ai2}`).

### AlreadyVoted

```solidity
error AlreadyVoted()
```

Reverted by `castVote` when the same voter wallet tries to
        cast a second vote on the same dispute. One-vote-per-voter is
        the v1 quorum prerequisite.

### VotersAlreadySet

```solidity
error VotersAlreadySet()
```

Reverted when `setAIVoters` is called after the voters are
        already set. One-shot, symmetric to `setBurnerRegistry` —
        hot-swapping the voter set after disputes are open would let a
        compromised admin redirect the 2-of-3 quorum.

### InvalidAIVoters

```solidity
error InvalidAIVoters()
```

Reverted when `setAIVoters` is called with a zero address for
        either voter slot.

### VotersNotSet

```solidity
error VotersNotSet()
```

M16.0: reverted by `createDispute` when the v1 voter set has
        not been wired yet (`setAIVoters` un-called). The three ballot
        slots are keyed by `{admin, ai1, ai2}`, so opening a dispute
        before the voters exist would alias the two unset slots to
        `address(0)` and break the fixed 3-slot finalize decode.

### NotMarkedForDecryption

```solidity
error NotMarkedForDecryption()
```

M16.0: reverted by `finalize` when the round's ballots have not
        been marked publicly decryptable yet (neither the all-voted
        trigger nor `requestFinalize` has run). Submitting a tally
        before the handles are decryptable is meaningless.

### JurorVoted

```solidity
event JurorVoted(uint256 disputeID, address juror, uint8 round)
```

A v1 fast-lane voter cast their (encrypted) ballot. Emits only
        the voter identity + round — NEVER the vote direction, which
        stays FHE-encrypted.

### RulingExecuted

```solidity
event RulingExecuted(uint256 disputeID, uint256 ruling, uint8 round)
```

A dispute round was tallied. `ruling`: 1 = seller-wins, 2 =
        buyer-wins, 0 = no-majority. `round` is the appeal round decided.

### FinalizationReady

```solidity
event FinalizationReady(uint256 disputeID, uint8 round)
```

M16.0: a round's three ballots are now publicly decryptable, so
        anyone can fetch the KMS-signed public decryption and call
        `finalize`. Emitted by the all-voted trigger in `castVote` and
        by the window-close `requestFinalize`. A keeper / the frontend
        watches this to drive permissionless finalization.

### constructor

```solidity
constructor(uint64 _voteWindow) public
```

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _voteWindow | uint64 | M16.1: per-round vote window in seconds. Production        default 24h; e2e short-window stack passes ~30s. |

### setBurnerRegistry

```solidity
function setBurnerRegistry(address _registry) external
```

Wire the `BurnerRegistry` consulted by `castVote` to resolve
        the juror wallet behind a calling `BurnerProxy`. Admin-gated
        and ONE-SHOT — subsequent calls revert with
        `RegistryAlreadySet`. Hot-swapping the registry is total
        privacy compromise.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _registry | address | The deployed `BurnerRegistry` singleton. |

### setBurnerProxyFactory

```solidity
function setBurnerProxyFactory(address _factory) external
```

M26.0 (C1): wire the `BurnerProxyFactory` that `_resolveWallet`
        uses to authenticate the calling proxy as canonical. Admin-gated
        and ONE-SHOT — subsequent calls revert `FactoryAlreadySet`,
        mirroring `setBurnerRegistry`. The factory address is part of
        every proxy's CREATE2 prediction, so it is the non-upgradeable
        auth anchor; a hot swap would re-point the canonical-proxy gate.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _factory | address | The deployed `BurnerProxyFactory` singleton. |

### setArbitrable

```solidity
function setArbitrable(address _arbitrable) external
```

M26.1 (Finding 2): wire the sole authorised arbitrable — the
        `FHEListingsGate` — that `createDispute` checks `msg.sender`
        against. Admin-gated and ONE-SHOT — subsequent calls revert
        `ArbitrableAlreadySet`, mirroring `setBurnerProxyFactory`. The
        reverse of the gate's `setArbitrator(court)` wiring; without it
        `raiseDispute → createDispute` reverts `OnlyArbitrable`.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _arbitrable | address | The deployed `FHEListingsGate` singleton. |

### setAIVoters

```solidity
function setAIVoters(address _ai1, address _ai2) external
```

Wire the two automated AI oracle voters that complete the v1
        fast-lane voter set `{admin, ai1, ai2}`. Admin-gated and
        ONE-SHOT — subsequent calls revert with `VotersAlreadySet`.
        Symmetric to `setBurnerRegistry`: hot-swapping the voter set
        after disputes are open would let a compromised admin
        redirect the 2-of-3 quorum.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _ai1 | address | The first AI oracle EOA. |
| _ai2 | address | The second AI oracle EOA. |

### arbitrationCost

```solidity
function arbitrationCost(bytes _extraData) public pure returns (uint256 cost)
```

ERC-792 cost estimator. Post-SR4 the extraData blob carries
        `(uint256 courtCostWei, CourtTier tier)`: the wei-denominated
        court cost sealed onto the listing at create time
        (STAKE_REDESIGN_SPEC.md §3.3.3 option (a)) plus the buyer's
        chosen tier. v1 reverts `UnsupportedTierInV1` on anything
        other than `Small` — `Medium` / `Large` arrive with the juror
        pool (M19+).

### createDispute

```solidity
function createDispute(uint256 _choices, bytes _extraData) external payable returns (uint256 disputeID)
```

_Create a dispute. Must be called by the arbitrable contract.
Must be paid at least arbitrationCost(_extraData)._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _choices | uint256 | Amount of choices the arbitrator can make in this dispute. |
| _extraData | bytes | Can be used to give additional info on the dispute to be created. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| disputeID | uint256 | ID of the dispute created. |

### castVote

```solidity
function castVote(uint256 disputeID, externalEuint128 inputKeyCt, bytes inputProof) external
```

### _resolveWallet

```solidity
function _resolveWallet() internal view returns (address wallet)
```

Resolve the wallet that owns the burner controlling
        `msg.sender` (a `BurnerProxy`). Reverts with
        `BurnerNotRegistered` if the registry is unset or the burner
        has no recorded owner, and with `NotCanonicalProxy` (M26.0,
        C1) if `msg.sender` is not the factory's canonical proxy for
        the burner it self-reports; a non-proxy caller reverts on the
        `burner()` call itself.

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| wallet | address | The wallet authorised at registry time. |

### _initBallots

```solidity
function _initBallots(uint256 disputeID, uint8 round) internal
```

M16.0: initialise a round's three ballot slots to DISTINCT
        "no vote" placeholders with persistent contract ACL. Called for
        round 0 at `createDispute` and for each new round at `appeal`.
        A juror who never votes keeps their placeholder, which tallies
        as an abstention.

_The placeholders MUST be distinct per slot: FHEVM derives a
        trivial ciphertext's handle deterministically from its
        plaintext, and public decryption rejects a handle list that
        contains duplicates. A shared zero would hand `finalize` three
        identical handles whenever ≥2 jurors abstain (e.g. a 0-vote
        dispute), failing KMS verification. We use a high reserved band
        (`type(uint128).max - slot`): never equal to a real ballot
        value (1 = seller / 2 = buyer), and a real ballot is an input
        ciphertext so it never collides with a trivial placeholder by
        handle either._

### _noVoteBallot

```solidity
function _noVoteBallot(uint128 slot) internal returns (euint128 placeholder)
```

M16.0: build a distinct, contract-owned "no vote" placeholder
        ballot for slot `slot` (0/1/2). See `_initBallots` for why the
        per-slot offset is required.

### _markDecryptable

```solidity
function _markDecryptable(uint256 disputeID, uint8 round) internal
```

M16.0: mark the round's three ballots publicly decryptable and
        flag the round ready for `finalize`. Idempotent — invoked by the
        all-voted trigger in `castVote` and (defensively re-invoked) by
        the window-close `requestFinalize`.

### requestFinalize

```solidity
function requestFinalize(uint256 disputeID) external
```

M16.0 (permissionless): when the vote window has closed without
        all three jurors voting, anyone may mark the round's ballots
        publicly decryptable so `finalize` can proceed. The all-voted
        path already marks inside `castVote`; this is the window-close
        path. Re-marking an already-marked round is a harmless no-op.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| disputeID | uint256 | The dispute whose current round is being finalised. |

### finalize

```solidity
function finalize(uint256 disputeID, bytes cleartexts, bytes decryptionProof) external
```

M16.0 (permissionless) — replaces the admin-gated
        `executeRuling`. Submits the KMS-signed public decryption of the
        round's three ballots; `FHE.checkSignatures` is the trust anchor
        that replaces `msg.sender == admin`. Applies the unchanged 2-of-3
        quorum and fires the `rule()` callback. The installed Zama FHE
        Solidity lib (v0.11.1) exposes no on-chain decryption oracle, so
        the off-chain `publicDecrypt` + on-chain signature check is the
        only trustless decryption model available.

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| disputeID | uint256 | The dispute being finalised (its current round). |
| cleartexts | bytes | ABI-encoded `(uint256,uint256,uint256)` — the                        decrypted ballots for `{admin, ai1, ai2}` in that                        fixed order. |
| decryptionProof | bytes | The KMS public-decryption proof over the ordered                        ballot handle list. |

### _recordVoter

```solidity
function _recordVoter(uint256 disputeID, uint8 round, address juror, uint256 vote) internal
```

M16.0 helper: record a decoded ballot direction into the
        round-indexed payout ledgers iff it is a real vote (1 = seller,
        2 = buyer). Abstentions / malformed ballots (anything else) are
        skipped, mirroring the old executeRuling which only pushed the
        explicit `votedSeller[]` / `votedBuyer[]` entries.

### disputeJurors

```solidity
mapping(uint256 => mapping(uint8 => mapping(address => uint256))) disputeJurors
```

### disputeVoters

```solidity
mapping(uint256 => mapping(uint8 => address[])) disputeVoters
```

### roundRuling

```solidity
mapping(uint256 => mapping(uint8 => uint256)) roundRuling
```

M21.1: per-round winning ruling, stored as `ruling + 1` (sentinel
        because ruling 0 = "no majority" is a real, distinguishable
        outcome). Backs the frontend per-round ruling-history read (M21.2
        site 5); `d.finalRuling` only retains the latest round's value.

### getJurorPayoutData

```solidity
function getJurorPayoutData(uint256 disputeID) external view returns (address[] majority, address[] minority)
```

### appeal

```solidity
function appeal(uint256 _disputeID, bytes _extraData) external payable
```

Bump `appealRound` and reset vote state so the v1 fast-lane
        voter set can re-vote within a fresh 24h window. Only the
        arbitrable contract that owns the dispute (the gate) may
        call this — the gate is the bookkeeper for appellant
        eligibility (loser-only for majority, buyer-only for tie),
        contingent contribution accounting, and the per-round
        `appealCost`. The 2-round cap is enforced here as a
        defense-in-depth backstop. SR5: extraData carries the
        appellant-chosen tier; v1 only accepts `Small` (cross-tier
        escalation is M19+).

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | The dispute being appealed. |
| _extraData | bytes |  |

### appealCost

```solidity
function appealCost(uint256 _disputeID, bytes) external view returns (uint256 cost)
```

Returns the wei-denominated stake the next appellant must
        attach. `2 × snapshotCourtCostWei` for round-1 majority,
        `4 × snapshotCourtCostWei` for round-2 majority, 0 for the
        buyer-only tie path. Caller (the gate) layers the appellant
        eligibility check on top — this view is shape-only.

### getAppealRound

```solidity
function getAppealRound(uint256 _disputeID) external view returns (uint8)
```

Helper accessor for the appeal-round counter. The default
        public-mapping getter on `disputes` returns the full tuple,
        which the gate would otherwise need to destructure across
        13 fields including FHE-typed slots — this view keeps the
        gate's appeal path readable.

### getRulingAndCourtCost

```solidity
function getRulingAndCourtCost(uint256 _disputeID) external view returns (uint256 ruling, uint128 snapshotCourtCostWei)
```

View companion to `currentRuling` that also returns the
        snapshot court cost. Saves the gate a second SLOAD on the
        appeal hot path.

### disputeStatus

```solidity
function disputeStatus(uint256 _disputeID) external view returns (enum IArbitrator.DisputeStatus status)
```

_Return the status of a dispute._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | ID of the dispute to rule. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| status | enum IArbitrator.DisputeStatus | The status of the dispute. |

### currentRuling

```solidity
function currentRuling(uint256 _disputeID) external view returns (uint256 ruling)
```

_Return the current ruling of a dispute. This is useful for parties to know if they should appeal._

#### Parameters

| Name | Type | Description |
| ---- | ---- | ----------- |
| _disputeID | uint256 | ID of the dispute. |

#### Return Values

| Name | Type | Description |
| ---- | ---- | ----------- |
| ruling | uint256 | The ruling which has been given or the one which will be given if there is no appeal. |

