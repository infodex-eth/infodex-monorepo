# Security limitations — InfoDEX v1

This document discloses, honestly and up front, the security limitations that ship with **v1** of the
InfoDEX marketplace. It is the public-facing companion to the internal
`SECURITY_REMEDIATION_SPEC.md` (internal); the limitations below are
**known and accepted** — the contract-level limitations (§1–§4) are scheduled for removal, and the
rating soft-signal (§5) for hardening, in later versions.

The remediation track (M22) hardened the contract's _money_ paths — per-escrow coverage reservation,
reputation honesty, locked-fund fixes, and a global solvency invariant. What follows is what v1 does
**not** yet guarantee. None of these break the wallet-only-payout or solvency invariants; they are
trust / decentralization / privacy limitations, disclosed so buyers and sellers can self-select.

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
