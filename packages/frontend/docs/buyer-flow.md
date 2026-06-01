# Buyer flow — purchase, receive, settle, dispute

This is the **buyer-side analog of [`listing-creation-flow.md`](./listing-creation-flow.md)**: the
authoritative "what to build" spec for everything a buyer does after a listing is published. It is the
source of truth for the `B1`–`B3` milestones in `LISTING_FLOW_ROADMAP.md` (internal).

The on-chain machinery this spec drives **already exists and is tested** in
`packages/contracts/contracts/FHEListingsGate.sol` + `EscrowLib.sol` + `JurorCourt.sol`. Nothing here
asks for new contract logic — the only contract change in the buyer track is the event groundwork in
`B0` (see [`../../../milestones/B0.md`](../../../milestones/B0.md)). This spec is about wiring the
**frontend** to that machinery.

## Relationship to other specs

- **`game-theory.md` (internal)** is authoritative for the court mechanics that `B3`
  surfaces (dispute routing, juror payouts, appeal stakes). This spec defers to it for all dispute math
  and only describes the buyer-facing UX around it.
- **`STAKE_REDESIGN_SPEC.md` (internal)** (SR1, SR4, SR5) is authoritative for the
  snapshotted dispute costs (`snapshotCourtCostWei`, `snapshotDeterrenceWei`) the buyer pays at dispute
  time and for the appeal stake schedule.
- **[`listing-creation-flow.md`](./listing-creation-flow.md)** owns the publisher/seller side and the
  AES + FHE + ANS-104 bundle format. The buyer reads that same bundle back out; the encrypted-content
  format is defined there, not here.

## Actors and the no-burner principle

The **seller** publishes through a `BurnerProxy` (the gate's `createListing` / `castVote` call
`_resolveWallet()` and revert unless `msg.sender` is a registered burner proxy). **The buyer does not.**
`buyListing` and the rest of the buyer surface (`allowBuyerToAccess`, `approveDelivery`,
`withdrawFromEscrow`, `raiseDispute`, `appeal`) take `msg.sender` directly as the wallet — no registry
indirection, no burner derivation. A buyer purchases straight from their connected wallet: one wallet
prompt, one click. This is a deliberate asymmetry from the publish flow and the buyer UI must not derive
or require a burner.

## Phase 1 — Purchase (`buyListing`)

Entry point: `buyListing(uint64 listingIdx)` `payable` on `FHEListingsGate`.

- `listingIdx` is the canonical index returned by `getListings` / shown on the listing-detail route.
- **Price → wei.** Listings are priced in `priceCentsUSD`. The contract converts at a **hardcoded** rate
  (`ETH_PRICE_IN_USD_8_DECIMALS`, currently `2000_00000000` — there is no live oracle in v1): the UI must
  compute `msg.value` the same way the contract does (`weiPerCent = 1e24 / ETH_PRICE_IN_USD_8_DECIMALS`,
  `costWei = priceCentsUSD × weiPerCent`). Overpayment is refunded by the contract, but the UI should
  send the exact amount.
- On success the contract: decrements available copies, increments `liveEscrowCount`, records the
  buyer's block number, and **creates an escrow** at `AwaitingBuyerDecision` with a **24h dispute
  deadline**.
- **Confirmation.** After `B0`, the buy is confirmed by the `CopyPurchased(buyer, listingIdx, escrowId)`
  event — this is also how the UI learns the `escrowId` to track. (Pre-`B0` there is no event and the
  escrow id can only be recovered by scanning, which is why `B0` precedes `B1`.)

## Phase 2 — Receive content (finality-gated access + decrypt)

The "content" a buyer receives on-chain is **decryption authorization on the listing's AES key
ciphertext** (`Listing.keyCt`, an `euint128`), granted via Zama's FHE ACL. There is no peer-to-peer key
exchange. When the grant lands depends on the listing's **finality mode**:

| Finality mode  | When the buyer gets the FHE ACL grant                                              |
| -------------- | ---------------------------------------------------------------------------------- |
| `SoftFinality` | Immediately, inside `buyListing` (the gate calls `FHE.allow(keyCt, msg.sender)`).  |
| `SafeFinality` | After **+4 blocks**: buyer sends a second tx, `allowBuyerToAccess(listingIdx)`.    |
| `HardFinality` | After **+64 blocks**: same second tx, once enough confirmations have passed.       |

The UI reads the listing's finality mode and, for Safe/Hard, waits the required block delta (tracked
against the recorded purchase block) before enabling the "receive" step and sending
`allowBuyerToAccess`.

Once the ACL is granted, the receive path is **identical to the existing seller cross-device recovery**
and must reuse those helpers (see [Reused helpers](#reused-frontend-helpers)):

1. `userDecrypt({ handle: listing.keyCt, … })` → recover the AES key.
2. Fetch the encrypted bundle (`/private.enc`) from Arweave by `listing.manifestId`.
3. AES-128-GCM decrypt with the recovered key + the listing's cleartext `iv`.
4. Render / offer download of the plaintext content.

## Phase 3 — Settle (approve, auto-settle, withdraw)

The buyer's payment is held by the gate (not by `EscrowLib`, which only does accounting). Settlement
routes the price to the seller via **pull-payment**:

- **Buyer approves early.** `approveDelivery(uint256 escrowId, uint8 rating)` → escrow flips to
  `Reviewed`, credits `pendingWithdrawals[seller] += amount`, and bumps seller reputation. This is the
  happy path and the primary buyer settle action.
- **Auto-settle.** If the buyer does nothing, after the 24h window anyone may call
  `claimPassedDeadline(escrowId)` → escrow flips to `ChallengePeriodEnded`, seller credited. (Surfacing
  this to the buyer is optional; the seller side already handles claiming.)
- **Seller collects.** The seller pulls funds with `withdrawFromEscrow()` (drains
  `pendingWithdrawals[msg.sender]`). This is a seller action, not a buyer one, but the buyer's
  purchases view should reflect when an escrow has settled.

## Phase 4 — Dispute and appeal (buyer-only)

Authoritative spec: **`game-theory.md` (internal)** + SR4/SR5. This spec only fixes the
buyer-facing surface; all payout/stake math lives there.

- **Raise.** `raiseDispute(uint256 escrowId, JurorCourt.CourtTier tier)` `payable`, **buyer-only**,
  **within the 24h window**. The buyer pays `snapshotCourtCostWei + snapshotDeterrenceWei` (read from the
  escrow/listing snapshots, not recomputed). Escrow flips to `InDispute`.
  - **Tier selector is degenerate in v1.** Only `Small` is accepted; `Medium` / `Large` revert
    `UnsupportedTierInV1`. The UI may show the selector disabled/explained but must default to `Small`.
- **Evidence.** `submitEvidence(...)` per ERC-1497 (evidence URI, typically an Arweave upload — the
  publish upload path can be reused for the artifact).
- **Appeal.** `appeal(disputeId)` `payable`. Per SR5: a **majority** verdict is appealable **by the
  losing party only**, with stake scaling `2× / 4× courtCostWei`; a **tie / no-majority** verdict is
  appealable **by the buyer only** at **0 extra stake** (reuses the prior round's already-staked
  courtCost). Max 2 rounds.
- **Finalize.** `finalizeIfAppealWindowClosed(...)` settles once the appeal window closes;
  `executeAppealFallback(...)` runs the **final 50/50 split** after two consecutive no-majority rounds;
  `triggerDefaultFinalization(...)` handles the default-to-seller brick.
- **Court progress** is shown via `B0`'s `JurorVoted` / `RulingExecuted` events plus the ERC-792
  `Ruling` / `Dispute` events.

## Escrow state machine (reference)

`EscrowLib.Status` (the buyer UI reads this via `getEscrow(escrowId)`):

```
AwaitingBuyerDecision ──approveDelivery──► Reviewed                 (seller credited)
        │             ──claimPassedDeadline (24h)──► ChallengePeriodEnded  (seller credited)
        └─raiseDispute─► InDispute ──rule──► AwaitingRetrial | AwaitingFinalization
                                                   │
                                   appeal / finalize / fallback
                                                   ▼
                              DisputeEndedBuyerWon | DisputeEndedPublisherWon
```

`Escrow` struct fields the UI reads: `buyer`, `seller`, `arbitrator`, `itemIdx` (listing index),
`amount` (price held), `disputeDeadline`, `retrialDeadline`, `buyerDisputeFee`, `status`.

## Chain gating

Buying requires FHE (`userDecrypt` to recover the key), so the buyer flow is **Sepolia-only**, gated by
`featuresFor(chainId)` in `src/lib/chain-config.ts` — exactly like publish. On read-only / non-FHE chains
the Buy button is disabled with the same capability messaging the publish CTA uses.

## Reused frontend helpers (do not reimplement)

The buyer receive path is the seller recovery path in reverse-role. Reuse:

- `userDecrypt({ handle: keyCt })` — the pattern already in
  `src/components/listings/my-listings-section.tsx` (cross-device recovery).
- `fetchPrivateEnc(manifestId)` — `src/lib/arweave/fetch.ts`.
- AES-128-GCM decrypt — the recover-content helpers under `src/lib/publish/`.
- Viem read/multicall + `featuresFor(chainId)` gating — as used by `pages/listing-detail.tsx`.

## Target module layout

```
src/lib/purchase/            # buyer-side counterpart to src/lib/publish/
  buy.ts                     # price→wei, buyListing call, CopyPurchased confirm
  access.ts                  # finality gating + allowBuyerToAccess + userDecrypt + fetch + AES decrypt
  escrow.ts                  # getEscrow reads, status helpers, approveDelivery
  dispute.ts                 # raiseDispute / submitEvidence / appeal / finalize (B3)
  purchases.ts               # enumerate CopyPurchased logs by buyer (B2)
```

This layout is the target, not a hard requirement — `B1`–`B3` may refine it, but the buyer-side module
lives under `src/lib/purchase/` and mirrors `src/lib/publish/`.

## Known v1 simplifications

- Hardcoded ETH/USD rate (no oracle).
- Native ETH only (no ERC20, no encrypted-balance payment).
- Court is the SR4/SR5 `{admin, ai1, ai2}` fast-lane; only the `Small` tier is live. Real juror pool is
  post-launch (M19) and invisible to the buyer.
