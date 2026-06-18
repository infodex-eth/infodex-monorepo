import { describe, expect, it } from "vitest";
import { decodeFunctionData } from "viem";

import { FHEListingsGate } from "@/contracts";
import { buildEvidence, evidenceToBytes } from "@/lib/publish";

import { ESCROW_STATUS } from "./escrow";
import {
  appealValueFor,
  availableAction,
  canSubmitEvidence,
  CourtTier,
  disputeOutcomeLabel,
  encodeAppealCall,
  friendlyDisputeError,
  type AvailableActionInput,
} from "./dispute";

// Shared clock for the guard table. `open` windows expire in the future,
// `closed` ones in the past.
const NOW = 1_000;
const OPEN = 2_000; // now <= deadline → window open
const CLOSED = 500; // now > deadline → window closed

function input(overrides: Partial<AvailableActionInput>): AvailableActionInput {
  return {
    status: ESCROW_STATUS.AwaitingBuyerDecision,
    appealRound: 0,
    currentRuling: 0,
    nowSec: NOW,
    disputeDeadline: OPEN,
    retrialDeadline: OPEN,
    isBuyer: true,
    isSeller: false,
    ...overrides,
  };
}

describe("availableAction — the UI never offers a reverting action", () => {
  it("raise: only the buyer, only inside the open dispute window", () => {
    expect(availableAction(input({ status: ESCROW_STATUS.AwaitingBuyerDecision }))).toBe("raise");
    expect(
      availableAction(input({ status: ESCROW_STATUS.AwaitingBuyerDecision, disputeDeadline: CLOSED }))
    ).toBe("none");
    expect(
      availableAction(input({ status: ESCROW_STATUS.AwaitingBuyerDecision, isBuyer: false }))
    ).toBe("none");
  });

  it("InDispute: no primary action (evidence is the only — secondary — option)", () => {
    expect(availableAction(input({ status: ESCROW_STATUS.InDispute }))).toBe("none");
  });

  describe("AwaitingFinalization (majority verdict)", () => {
    const base = { status: ESCROW_STATUS.AwaitingFinalization };

    it("buyer lost (ruling 1) inside the window with rounds left → appeal", () => {
      expect(availableAction(input({ ...base, currentRuling: 1, appealRound: 0 }))).toBe("appealLoser");
      expect(availableAction(input({ ...base, currentRuling: 1, appealRound: 1 }))).toBe("appealLoser");
    });

    it("buyer won (ruling 2) → no appeal (winner can't self-appeal)", () => {
      expect(availableAction(input({ ...base, currentRuling: 2 }))).toBe("none");
    });

    it("non-buyer never sees the buyer's appeal CTA", () => {
      expect(availableAction(input({ ...base, currentRuling: 1, isBuyer: false }))).toBe("none");
    });

    it("rounds exhausted (round 2) → no appeal", () => {
      expect(availableAction(input({ ...base, currentRuling: 1, appealRound: 2 }))).toBe("none");
    });

    it("window closed → finalize (anyone)", () => {
      expect(
        availableAction(input({ ...base, currentRuling: 1, retrialDeadline: CLOSED }))
      ).toBe("finalize");
      expect(
        availableAction(input({ ...base, currentRuling: 2, retrialDeadline: CLOSED }))
      ).toBe("finalize");
    });
  });

  describe("AwaitingRetrial (no-majority round)", () => {
    const base = { status: ESCROW_STATUS.AwaitingRetrial };

    it("buyer-only free tie appeal while the window is open", () => {
      expect(availableAction(input({ ...base, appealRound: 0 }))).toBe("appealTieBuyer");
      expect(availableAction(input({ ...base, appealRound: 1 }))).toBe("appealTieBuyer");
      expect(availableAction(input({ ...base, isBuyer: false }))).toBe("none");
      expect(availableAction(input({ ...base, appealRound: 2 }))).toBe("none");
    });

    it("window closed: round-2 → fallback, round-1 → fallback (H3/M22.2b), round-0 → default", () => {
      expect(availableAction(input({ ...base, appealRound: 2, retrialDeadline: CLOSED }))).toBe(
        "fallback"
      );
      expect(availableAction(input({ ...base, appealRound: 0, retrialDeadline: CLOSED }))).toBe(
        "triggerDefault"
      );
      expect(availableAction(input({ ...base, appealRound: 1, retrialDeadline: CLOSED }))).toBe(
        "fallback"
      );
    });
  });

  it("terminal statuses offer nothing", () => {
    for (const status of [
      ESCROW_STATUS.Reviewed,
      ESCROW_STATUS.ChallengePeriodEnded,
      ESCROW_STATUS.DisputeEndedBuyerWon,
      ESCROW_STATUS.DisputeEndedPublisherWon,
    ]) {
      expect(availableAction(input({ status }))).toBe("none");
    }
  });
});

describe("availableAction — seller (publisher) role", () => {
  // The seller is escrow.seller (= listing.publisher) and is never isBuyer. It is
  // only ever offered the loser-appeal on a BuyerWins majority plus the
  // role-agnostic terminators — never raise, never a tie appeal, never a
  // winner self-appeal.
  const asSeller = { isBuyer: false, isSeller: true } as const;

  describe("AwaitingFinalization (majority verdict)", () => {
    const base = { status: ESCROW_STATUS.AwaitingFinalization, ...asSeller };

    it("BuyerWins (ruling 2) inside the window with rounds left → appeal (publisher is the loser)", () => {
      expect(availableAction(input({ ...base, currentRuling: 2, appealRound: 0 }))).toBe("appealLoser");
      expect(availableAction(input({ ...base, currentRuling: 2, appealRound: 1 }))).toBe("appealLoser");
    });

    it("SellerWins (ruling 1) → none (the publisher won — no winner self-appeal)", () => {
      expect(availableAction(input({ ...base, currentRuling: 1 }))).toBe("none");
    });

    it("BuyerWins but rounds exhausted (round 2) → none", () => {
      expect(availableAction(input({ ...base, currentRuling: 2, appealRound: 2 }))).toBe("none");
    });

    it("BuyerWins but window closed → finalize (anyone)", () => {
      expect(availableAction(input({ ...base, currentRuling: 2, retrialDeadline: CLOSED }))).toBe(
        "finalize"
      );
    });
  });

  it("AwaitingBuyerDecision → none (raises are buyer-only — the seller never raises)", () => {
    expect(availableAction(input({ status: ESCROW_STATUS.AwaitingBuyerDecision, ...asSeller }))).toBe(
      "none"
    );
  });

  it("AwaitingRetrial open window → none (tie / no-majority appeals are buyer-only)", () => {
    expect(
      availableAction(input({ status: ESCROW_STATUS.AwaitingRetrial, appealRound: 0, ...asSeller }))
    ).toBe("none");
    expect(
      availableAction(input({ status: ESCROW_STATUS.AwaitingRetrial, appealRound: 1, ...asSeller }))
    ).toBe("none");
  });

  it("AwaitingRetrial window closed → the same role-agnostic terminators the buyer sees", () => {
    const base = { status: ESCROW_STATUS.AwaitingRetrial, retrialDeadline: CLOSED, ...asSeller };
    expect(availableAction(input({ ...base, appealRound: 0 }))).toBe("triggerDefault");
    expect(availableAction(input({ ...base, appealRound: 1 }))).toBe("fallback");
    expect(availableAction(input({ ...base, appealRound: 2 }))).toBe("fallback");
  });

  it("InDispute → none (voting; evidence is the only — secondary — option)", () => {
    expect(availableAction(input({ status: ESCROW_STATUS.InDispute, ...asSeller }))).toBe("none");
  });
});

describe("canSubmitEvidence", () => {
  it("is true only during an active dispute", () => {
    expect(canSubmitEvidence(ESCROW_STATUS.InDispute)).toBe(true);
    expect(canSubmitEvidence(ESCROW_STATUS.AwaitingRetrial)).toBe(true);
    expect(canSubmitEvidence(ESCROW_STATUS.AwaitingFinalization)).toBe(true);
    for (const s of [
      ESCROW_STATUS.AwaitingBuyerDecision,
      ESCROW_STATUS.Reviewed,
      ESCROW_STATUS.ChallengePeriodEnded,
      ESCROW_STATUS.DisputeEndedBuyerWon,
      ESCROW_STATUS.DisputeEndedPublisherWon,
    ]) {
      expect(canSubmitEvidence(s)).toBe(false);
    }
  });
});

describe("appealValueFor", () => {
  it("stakes the appeal cost for a majority-loser appeal, nothing for a tie appeal", () => {
    expect(appealValueFor("appealLoser", 5_000n)).toBe(5_000n);
    expect(appealValueFor("appealTieBuyer", 5_000n)).toBe(0n);
    expect(appealValueFor("finalize", 5_000n)).toBe(0n);
  });
});

describe("disputeOutcomeLabel", () => {
  it("labels outcomes from the buyer's perspective and disambiguates the 50/50 fallback", () => {
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedBuyerWon, false, true)).toMatch(
      /you were refunded/i
    );
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedPublisherWon, false, true)).toMatch(
      /publisher won/i
    );
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedPublisherWon, true, true)).toMatch(/50\/50/);
    expect(disputeOutcomeLabel(ESCROW_STATUS.InDispute, false, true)).toBeNull();
  });

  it("flips the win/loss copy for the publisher; the 50/50 fallback stays role-neutral", () => {
    // Publisher (isBuyer=false): a buyer-won verdict means the publisher LOST —
    // never the buyer-centric "you were refunded".
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedBuyerWon, false, false)).toMatch(
      /buyer was refunded/i
    );
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedBuyerWon, false, false)).not.toMatch(
      /you were refunded/i
    );
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedPublisherWon, false, false)).toMatch(
      /you won/i
    );
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedPublisherWon, true, false)).toMatch(/50\/50/);
  });
});

describe("encodeAppealCall", () => {
  it("encodes appeal(escrowId, Small) and threads the stake as the call value", () => {
    const call = encodeAppealCall({ escrowId: 7n, appealValueWei: 12_345n });
    expect(call.to).toBe(FHEListingsGate.address);
    expect(call.value).toBe(12_345n);
    const decoded = decodeFunctionData({ abi: FHEListingsGate.abi, data: call.data });
    expect(decoded.functionName).toBe("appeal");
    expect(decoded.args).toEqual([7n, CourtTier.Small]);
  });
});

describe("buildEvidence / evidenceToBytes", () => {
  it("produces the ERC-1497 envelope with stable field order", () => {
    const e = buildEvidence({ name: "Receipt", description: "Item never arrived", fileURI: "ar://x" });
    expect(e).toEqual({ name: "Receipt", description: "Item never arrived", fileURI: "ar://x" });
    const bytes = evidenceToBytes(e);
    expect(new TextDecoder().decode(bytes)).toBe(
      '{"name":"Receipt","description":"Item never arrived","fileURI":"ar://x"}'
    );
  });
});

describe("friendlyDisputeError", () => {
  it("maps the SR4/SR5 custom errors and a user rejection", () => {
    expect(friendlyDisputeError(new Error("user rejected the request"))).toMatch(/declined/i);
    expect(friendlyDisputeError({ shortMessage: "OnlyBuyerCanAppealTie()" })).toMatch(/tied/i);
    expect(friendlyDisputeError({ shortMessage: "AppealRoundsExhausted()" })).toMatch(/exhausted/i);
    expect(friendlyDisputeError({ shortMessage: "UnsupportedTierInV1()" })).toMatch(/Small/i);
  });

  it("passes an unrecognised message through", () => {
    expect(friendlyDisputeError(new Error("boom"))).toBe("boom");
  });
});
