import type { VoterName } from "./lifecycle";

/// Expected-credit engine for `task:lifecycle-sepolia` — a line-for-line TS
/// mirror of the contract settlement bookkeeping, derived from:
///   - `FHEListingsGate.appeal`            (per-round contribution split)
///   - `EscrowLib.settleAtRuling/forceFinalize/approveDelivery`
///   - `SettlementLib.applyContingentSettlement` (both ruling branches)
///   - `SettlementLib.applyAppealFallback` (contingent walk + 50/50)
///   - `FHEListingsGate._unlockStake`      (sold-out stake refund)
///   - `FHEListingsGate.triggerDefaultFinalization`
///
/// Given a scenario's script (rounds, appeal actions, final ruling) and the
/// on-chain constants (A, C, D, stake), it returns the exact expected
/// `pendingWithdrawals` delta per ROLE. The harness aggregates roles to
/// addresses (the deployer is BOTH the seller and the `admin` juror) and
/// asserts the on-chain deltas match to the wei.
///
/// Model assumptions (all guaranteed by the harness's throwaway-listing
/// shape): fully-staked ONE-copy listing (`stake = C + D`), sole live escrow,
/// floor-0 buy (`reservedCoverageWei = 0`, `freeBaseWei = stake` — the
/// buyer-win slash draws the WHOLE base as free stake), dispute fee paid
/// exactly `C + D`. The fallback branch additionally hard-codes the
/// sole-escrow shape (`refundBase = stakedWei`, the whole surviving base) —
/// wrong for a listing with a live sibling escrow, so never reuse it for
/// multi-escrow fallback scenarios without teaching it the reservation split.

export type Role = "buyer" | "seller" | VoterName;

export interface AppealAction {
  /** Who filed the majority appeal that OPENED round `opensRound`. Tie
   *  appeals are free and write no contribution — do not list them. */
  appellant: "buyer" | "publisher";
  /** 1 or 2 — the round the appeal opens (cost = C << opensRound). */
  opensRound: number;
}

export type Terminal = "finalize-majority" | "default" | "fallback";

export interface LedgerInput {
  A: bigint;
  C: bigint;
  D: bigint;
  /** `listing.stakedWei` at settle (C + D for the fully-staked throwaways). */
  stake: bigint;
  /** One-copy listings sell out at buy → `_unlockStake` refunds the
   *  surviving base to the publisher on the terminal tx. Infinite listings
   *  stay Active → no sold-out refund. */
  soldOut: boolean;
  /** This escrow's buy-time coverage reservation — EXACTLY the
   *  `minCoverageWei` the buyer demanded (floor-0 buys reserve 0). */
  reservedCoverageWei: bigint;
  /** Free (unreserved) base at settle: `stakedWei − reservedStakeWei[idx]`.
   *  For a sole-escrow floor-0 buy this is the WHOLE stake — the buyer-wins
   *  slash draws `drawableBase = reservedCoverageWei + freeBaseWei`. */
  freeBaseWei: bigint;
  appeals: AppealAction[];
  terminal: Terminal;
  /** Final ruling: 1 seller / 2 buyer for finalize-majority, 0 otherwise. */
  finalRuling: 0 | 1 | 2;
  /** Jurors whose FINAL-round ballot equals the final ruling (majority). */
  finalMajority: VoterName[];
}

export interface ExpectedCredits {
  perRole: Map<Role, bigint>;
  /** Platform (feeStore) delta — no on-chain getter; logged + used for the
   *  conservation cross-check, not asserted directly. */
  feeStore: bigint;
  /** Value of the terminal slash event (StakeSlashed on ruling 2 /
   *  BuyerFeeSlashed on ruling 1); undefined for default/fallback. */
  slashedWei?: bigint;
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);

export function computeExpected(input: LedgerInput): ExpectedCredits {
  const { A, C, D, stake, soldOut, appeals, terminal, finalRuling, finalMajority } = input;
  const credits = new Map<Role, bigint>([
    ["buyer", 0n],
    ["seller", 0n],
    ["admin", 0n],
    ["ai1", 0n],
    ["ai2", 0n],
  ]);
  const add = (role: Role, wei: bigint) => credits.set(role, credits.get(role)! + wei);
  let feeStore = 0n;
  let slashedWei: bigint | undefined;

  // --- Replay the appeal bookkeeping (FHEListingsGate.appeal) -------------
  let buyerCourtStake = C;
  let publisherCourtStake = C;
  let publisherAppealHeld = 0n;
  let stakedWei = stake;
  const contribs: { appellant: "buyer" | "publisher"; contingent: bigint }[] = [];
  for (const a of appeals) {
    const cost = C << BigInt(a.opensRound);
    const own = cost / 2n;
    const contingent = cost - own;
    if (a.appellant === "buyer") {
      buyerCourtStake += own;
      publisherAppealHeld += contingent;
      publisherCourtStake += contingent;
    } else {
      publisherAppealHeld += own;
      publisherCourtStake += own;
      buyerCourtStake += contingent;
    }
    contribs.push({ appellant: a.appellant, contingent });
  }

  // --- Terminal settlement -------------------------------------------------
  if (terminal === "finalize-majority") {
    if (finalRuling !== 1 && finalRuling !== 2) {
      throw new Error("finalize-majority requires finalRuling 1 or 2");
    }
    const J = BigInt(finalMajority.length);

    if (finalRuling === 2) {
      // BUYER WINS — settleAtRuling routes A to the buyer, then
      // applyContingentSettlement's ruling==2 branch.
      add("buyer", A);
      const loserContingentRefund = contribs
        .filter((c) => c.appellant === "publisher")
        .reduce((s, c) => s + c.contingent, 0n);
      const jurorPool = publisherCourtStake;
      const baseCourtCost = jurorPool - publisherAppealHeld; // == C
      // `drawableBase = reservedCoverageWei + freeBase` (SettlementLib): a
      // floor-0 buy reserves nothing, so the whole free base is drawable.
      const drawable = input.reservedCoverageWei + input.freeBaseWei;
      const fromStakeJurors = min(baseCourtCost, drawable);
      const fromStakePlatform = min(D, drawable - fromStakeJurors);
      const slashedBase = fromStakeJurors + fromStakePlatform;
      stakedWei -= slashedBase;
      slashedWei = slashedBase;

      const perJuror = J > 0n ? jurorPool / J : 0n;
      for (const name of finalMajority) add(name, perJuror);
      feeStore += J > 0n ? jurorPool - perJuror * J : jurorPool;
      feeStore += fromStakePlatform;

      const buyerCourtCostGap = baseCourtCost - fromStakeJurors;
      const buyerCourtRefund = buyerCourtStake - loserContingentRefund - buyerCourtCostGap;
      add("buyer", D + buyerCourtRefund);
      add("seller", loserContingentRefund);
    } else {
      // SELLER WINS — settleAtRuling routes A to the seller, then the
      // ruling==1 branch: jurors from the buyer side, platform +D, appeal
      // residuals unwound.
      add("seller", A);
      const loserContingentRefund = contribs
        .filter((c) => c.appellant === "buyer")
        .reduce((s, c) => s + c.contingent, 0n);
      const jurorPool = buyerCourtStake;
      const perJuror = J > 0n ? jurorPool / J : 0n;
      for (const name of finalMajority) add(name, perJuror);
      feeStore += (J > 0n ? jurorPool - perJuror * J : jurorPool) + D;
      slashedWei = jurorPool + D;

      const publisherAppealOwn = publisherCourtStake - C - loserContingentRefund;
      if (publisherAppealOwn > 0n) add("seller", publisherAppealOwn);
      if (loserContingentRefund > 0n) add("buyer", loserContingentRefund);
      // listing.stakedWei untouched (SR1).
    }
  } else if (terminal === "default") {
    // Round-0 no-majority abandoned: forceFinalize (seller +A, ZERO rep) +
    // the M7 fee split (buyer +D, platform +C). Jurors nothing.
    add("seller", A);
    add("buyer", D);
    feeStore += C;
  } else {
    // fallback — applyAppealFallback: contingent walk, residual refunds,
    // 50/50 of A. Platform intentionally untouched.
    for (const c of contribs) {
      add(c.appellant === "publisher" ? "seller" : "buyer", c.contingent);
      if (c.appellant === "publisher") {
        buyerCourtStake -= c.contingent;
      } else {
        publisherAppealHeld -= c.contingent;
        publisherCourtStake -= c.contingent;
      }
    }
    add("buyer", buyerCourtStake + D);
    const refundBase = stakedWei; // sole live escrow → whole base is free
    stakedWei = 0n;
    add("seller", refundBase + publisherAppealHeld);
    const half = A / 2n;
    add("buyer", A - half);
    add("seller", half);
  }

  // --- _unlockStake sold-out refund (runs on the terminal tx) -------------
  if (soldOut && stakedWei > 0n) {
    add("seller", stakedWei);
    stakedWei = 0n;
  }

  return { perRole: credits, feeStore, slashedWei };
}

/// Aggregate role-level expected credits into per-address deltas. The
/// deployer is both the seller and the `admin` juror; any other coincident
/// addresses (none expected) aggregate the same way.
export function expectedByAddress(
  expected: ExpectedCredits,
  addressOf: Record<Role, string>,
): Map<string, bigint> {
  const byAddr = new Map<string, bigint>();
  for (const [role, wei] of expected.perRole) {
    const addr = addressOf[role].toLowerCase();
    byAddr.set(addr, (byAddr.get(addr) ?? 0n) + wei);
  }
  return byAddr;
}
