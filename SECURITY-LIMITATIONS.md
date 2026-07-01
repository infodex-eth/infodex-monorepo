# Security limitations — infodex v1

This document discloses, honestly and up front, the security limitations that ship with **v1** of the
infodex marketplace. It is the public-facing companion to the internal
`SECURITY_REMEDIATION_SPEC.md` (internal); the limitations below are
**known and accepted** — the contract-level limitations (§1–§4) are scheduled for removal, and the
rating soft-signal (§5) for hardening, in later versions.

The remediation track (M22) hardened the contract's _money_ paths — per-escrow coverage reservation,
reputation honesty, locked-fund fixes, and a global solvency invariant. What follows is what v1 does
**not** yet guarantee. None of these break the wallet-only-payout or solvency invariants; they are
trust, decentralization, privacy, and liveness limitations, disclosed so buyers and sellers can
self-select. §1–§5 are contract-level; §6–§9 cover the frontend / operational and court-mechanics
residuals surfaced by the pre-launch security review.

## 1. Verdicts are fully centralized (M2)

The v1 court runs a single **fast-lane** tier whose voter set is exactly `{admin, ai1, ai2}` — the
platform admin plus two automated AI oracles, **all admin-controlled** — deciding every dispute by a
2-of-3 quorum. There is no independent, staked juror pool in v1 (the Medium / Large tiers and the
token-based juror pool arrive in v2 / M19).

**What "trustless finalization" does and does not cover.** M16.0 made dispute _finalization_
permissionless: once the votes are in (or the vote window closes), anyone can mark the ballots
publicly-decryptable and submit the KMS-signed tally to `finalize` (`FHE.checkSignatures`), which
applies the 2-of-3 quorum and executes the ruling — no trusted decryptor, no admin-gated
`executeRuling`. But this secures only the **tally**, not the **votes**. The three votes themselves
still come entirely from admin-controlled keys, so **the platform decides every verdict**. Trustless
finalization removes the platform's ability to _miscount_ an honest vote set; it does not remove the
platform's ability to _cast_ the votes.

**Mitigation / roadmap.** v2's reputation-and-stake-weighted juror pool (M19), plus juror slashing
(M17, M18), replace the AI/admin voters on the Medium and Large tiers with independent,
economically-accountable jurors. The fast-lane remains in v2 only as a cheap / quick option.

## 2. Permanent juror FHE ACL + jurors are the platform (M5)

To rule on a dispute, a v1 juror is granted `FHE.allow` on the disputed listing's encrypted content
key so it can inspect the goods. That decryption ACL is **permanent** — it is never revoked after the
dispute closes. Combined with §1 (the jurors **are** the platform), this means:

> The platform can buy + dispute any listing through a sock-puppet buyer for **~free** (the court
> cost, deterrence, and juror rewards all cycle back to the platform, which is buyer, juror, and
> fee-recipient at once), and thereby obtain **perpetual decryption** of that listing's content.

In other words, listing content is **not** confidential from the platform operator in v1. The FHE
layer protects content from _other buyers and the public_, not from the operator who controls the
juror keys.

**Mitigation / roadmap.** Revocable, dispute-scoped juror ACLs and an independent juror pool (M19)
remove the "jurors == platform" identity that makes the sock-puppet attack ~free. Until then, do not
publish content you are unwilling to disclose to the platform operator.

## 3. Deferred reputation exposure-netting residual (ship-gate)

v1's reputation model (M-REP, M22.4) binds a publisher's _displayed_ reputation to **currently-locked,
slashable capital**: `getTrustValue` uses `freeStake = stakedWei - reservedStakeWei` for the liquid
term and caps the reputation term at `min(R_n, publisherLockedStakeWei)`. The **hard** guarantee —
each buyer's per-escrow `reservedCoverageWei`, reserved at buy time and never silently diluted by a
later concurrent buyer (M-COVER, M22.3) — is **always honest**.

The **residual** is the _soft_ cross-listing signal. Without per-publisher **exposure-netting**,
stake locked on listing X still vouches (as a reputation soft-signal) for listing Y, even though a
scam on Y slashes **Y's** stake, not X's. A publisher can therefore spread one pool of conviction
across many listings such that the aggregate _displayed_ trust overstates the per-listing slashable
backing — but only on the soft reputation signal, **never** on the hard per-escrow reservation a
buyer actually locks in at buy.

**This is a real buyer-harm, not merely a display artifact.** A buyer who leans on the displayed
Trust % for a listing they purchase with **zero** reserved coverage (`minCoverageWei = 0`) can be
misled: the soft signal may read high on stake that backs a _different_ listing, while the copy they
bought has no slashable backing of its own. The hard guarantee exists only for the coverage a buyer
**reserves at buy** — a zero-coverage purchase inherits none of it. Read the Trust % alongside the
coverage you actually reserve, never as a substitute for it.

> **This disclosure is the hard ship-gate for the v1 redeploy (M22.6).** See
> `SECURITY_REMEDIATION_SPEC.md` (internal) §2.2.

**Mitigation / roadmap.** Per-publisher exposure-netting at **M19** nets locked stake against
outstanding exposure so the soft signal can no longer overstate per-listing backing. Until then,
buyers who need a hard guarantee should rely on the per-escrow coverage they reserve at buy
(`minCoverageWei`), which is exact and un-dilutable.

## 4. Jurors are not slashed in v1 (L3, L4)

v1 has **no on-chain juror slashing**. Two review findings capture this: non-participating and
minority jurors are not penalised (**L3**), and a buyer-abandoned dispute pays jurors nothing
(**L4**). Both are **inert in v1**: the court is `{admin, ai1, ai2}` (§1) — platform bots that
always vote — and `castVote` posts no juror stake, so there is no independent juror to penalise and
nothing staked to slash. (Since M7, a buyer-abandoned no-majority refunds the buyer's deterrence and
the platform keeps only the court cost — see below.) These are not open v1 risks; they become live
gaps only once jurors are independent and staked.

**Mitigation / roadmap.** The token-based juror pool (**M19**) introduces staked, independent
jurors; non-participant slashing (**M17**) and minority slashing (**M18**) then have real stake to
act on.

## 5. Average rating is a gameable soft signal

The per-listing **average buyer rating** (★ x/10 · N ratings) shown on the listing card, the
listing-detail trust block, and the buy panel — and summed (Σsum / Σcount) into the publisher-wide
badge on the profile page (`/user/:address`) — is a **soft** signal, and a weaker one than §3's
reputation / Trust %. Unlike the §3 reputation residual, which v1 binds to currently-locked,
slashable capital (M-REP), the average rating has **no stake behind it** and is **gameable via
self-purchase**: a publisher can buy their own listing through a sock-puppet buyer and rate it
10/10, inflating the average at the near-costless price of one self-dealt sale.

The rating is therefore shown as **supplementary** to the hard coverage / Trust metrics, never as a
substitute, and the **visible rating count is the buyer's guard**: the badge always shows N, so a
self-dealt "★ 10/10 · 1 rating" reads as the weak signal it is, while a high average over many
independent ratings is harder to manufacture. The score is computed on-chain over **completed, rated
purchases only** — auto-settled and disputed sales are excluded — mirroring the in-app `RatingBadge`
copy ("a soft signal separate from the staking-based Trust %"). The profile-page publisher-aggregate
badge is the same signal summed across the publisher's listings, carrying no separate trust claim.

**Mitigation / roadmap.** Self-purchase rating inflation is curtailed by the v2 independent juror
pool (M19) that removes the ~free sock-puppet self-deal (§2), and by weighting ratings toward
stake-backed, dispute-free purchases. Until then, treat the average as one weak input alongside the
hard, un-dilutable per-escrow coverage a buyer reserves at buy (§3) — and read the rating **count**,
not just the score.

## 6. Fund-recovery & liveness residuals (v1 frontend)

These are **not** protocol fund-locks — the wallet-only-payout and solvency invariants hold, and in
every case the funds are recoverable on-chain. They are UX / recovery gaps the app does not yet fully
paper over. (The pre-launch review's two other locked-fund items — the standalone-delist proxy refund
and the party-driven finalize's relayer dependency — were **fixed** in the frontend before launch: a
delist now sweeps its refund to the wallet, and the finalize surfaces a relayer-retry affordance.)

- **M-LOCK3 — stake commits before the Arweave upload confirms.** Publishing lands the listing +
  stake on-chain first, then streams the encrypted bundle to Arweave via Turbo. If the device dies
  between the on-chain commit and the upload, the listing is live-but-contentless with stake
  committed. It is recoverable via the IndexedDB-backed **`PendingUploadsBanner` resume** (and the
  "Finish upload" flow on the account page), but **only on Sepolia with the same wallet + re-derived
  burner** — the AES key is reconstructed from the wallet-bound on-chain FHE handle and is never
  persisted, so a lost wallet forfeits the recovery. **Roadmap:** a staging sentinel so a listing is
  only feed-visible once its bundle is confirmed live.
- **L2 — a burner is unrecoverable if its controlling wallet is lost.** The burner is an HKDF of a
  deterministic wallet EIP-712 signature (never stored), so losing the wallet loses the burner — and
  any ETH or Turbo credit on it, plus the M-LOCK3 recovery path. This is by design (no persisted key
  material); it compounds M-LOCK3.
- **L3 — the withdraw UI is Sepolia-gated.** `pendingWithdrawals[wallet]` is a plain ETH balance that
  can be drained from any chain, but the withdraw surfaces (`ClaimSettlement` / `ClaimableBalance` /
  the burner sweep) render only where `featuresFor(chainId).fheWritesEnabled` (Sepolia). A user
  viewing another chain sees no exit — **funds are safe, the button is just hidden.** Switch to
  Sepolia to withdraw.

## 7. The Content-Security-Policy ships only in the production build (L6)

The strict CSP (no `unsafe-inline`, gated `img-src` / `connect-src`) that backstops the markdown
sanitizer is injected as a `<meta>` tag by the **production Vite build only**. Under `pnpm dev`, or if
the static bundle is re-hosted behind a server that strips the meta, the app runs **without** the CSP
backstop — the DOMPurify allow-list + URL guards are then the sole defense (they are designed to hold
on their own; the CSP is defense-in-depth). The public deployment is a production build, so the CSP is
present there. **Roadmap:** serve the CSP as an HTTP response header at the hosting layer so it is
host-independent.

## 8. A juror's burner key can grief the vote quorum (audit Finding 6)

`castVote` resolves the voter's wallet **live** on every vote via `burnerOwner[burnerEOA]`, and that
mapping is mutable (`revokeBurner` / `fundAndRegister`). A holder of a **juror** burner's key
(inherently an insider / key-leak scenario — the v1 voters are `{admin, ai1, ai2}`) can revoke or
rebind it mid-dispute, DoSing that juror's quorum slot → a forced no-majority → `AwaitingRetrial` /
the 50/50 fallback. This is **liveness, not vote theft**: rebinding to an arbitrary outsider wallet is
blocked by `NotAuthorizedVoter`, and existing listings / escrows are immune (their publisher / buyer
are sealed addresses). **Roadmap:** snapshot voter resolution at dispute-open instead of reading it
live per vote.

## 9. Duplicate-ballot finalize DoS — closed by C1, real-KMS behavior unverified (audit Finding 3)

A pre-launch finding: an attacker who could occupy ≥2 of the three juror slots could write **identical**
ciphertext handles into two ballot slots, so that finalize's `publicDecrypt([H, H, H_other])` — a list
with a duplicate — would be rejected by the KMS and wedge the dispute (the disputed escrow's funds
locked). **This is closed by C1** (the M26.0 canonical-proxy authentication in `_resolveWallet`): the
burner-proxy spoof was the prerequisite for occupying a second juror slot, and C1 blocks it, so no
anon can plant duplicate handles.

One honesty caveat remains. The DoS was probed against the pinned **mock** coprocessor
(`@fhevm/mock-utils`), which **de-dupes** identical handles — it accepted the duplicate list and
returned a valid proof, so the DoS never fired there. But the gate's `_initBallots` comment assumes the
**real KMS rejects** duplicates — the _opposite_ of the observed mock behavior. So the real-Sepolia-KMS
duplicate-handle behavior is **unverified** (a live KMS test is deferred). Either way C1 removes the
only path to _planting_ duplicates, so the escalation is closed regardless; we disclose the
unverified-KMS caveat for completeness. **Roadmap:** a live-KMS duplicate-handle test, plus optional
defense-in-depth rejecting a `castVote` ballot handle that collides with another slot.

## What v1 _does_ guarantee

For balance, the properties the remediation track **does** lock down (see
`SECURITY_REMEDIATION_SPEC.md` (internal) and the working-invariants in
`LISTING_FLOW_ROADMAP.md` (internal)):

- **Wallet-only payouts** — every value-emitting path terminates at `pendingWithdrawals[wallet]` (or
  the single documented `delistListing` refund), never a proxy / burner address.
- **Per-escrow coverage reservation** — a buyer's reserved coverage is snapshotted at buy and cannot
  be silently diluted by a later concurrent buyer (M-COVER).
- **Reputation honesty** — displayed reputation never exceeds currently-locked slashable stake;
  farmed-then-reclaimed reputation collapses (M-REP).
- **No party-to-party transfers in disputes** — the winner recovers only their own stake / fee;
  juror and platform amounts do not depend on which side won (incentive neutrality). A buyer-abandoned
  no-majority refunds the buyer's deterrence and lets the platform keep only the court cost (M7).
- **Global solvency invariant** — the contract's ETH ledger is conserved across every settlement path
  (the M22.1 harness).
- **Honest rating provenance** — the average rating is tallied on-chain over completed, rated
  purchases only and always displayed with its rating count; it is a soft, supplementary signal (§5),
  never folded into the hard coverage / Trust % guarantees above.
