import { beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, type PublicClient } from "viem";

import { FHEListingsGate } from "@/contracts";
import {
  buildEvidence,
  buildTopUpTx,
  evidenceToBytes,
  getBalance,
  getCost,
  getTurboPaymentWallet,
  signSingleDataItem,
  submitFundTransaction,
  uploadDataItem,
  wincToWei,
} from "@/lib/publish";
import { createBurnerBroadcaster } from "@/lib/burner";
import { fetchEvidence } from "@/lib/arweave/fetch";

import { COPY_PURCHASED_FROM_BLOCK, ESCROW_STATUS } from "./escrow";
import {
  appealValueFor,
  availableAction,
  canStillAppeal,
  canSubmitEvidence,
  CourtTier,
  disputeOutcomeLabel,
  encodeAppealCall,
  friendlyDisputeError,
  isAbandonment,
  isResolvedDispute,
  readDisputeEvidence,
  RULING,
  uploadEvidenceArtifact,
  type AbandonmentInput,
  type AvailableActionInput,
  type BurnerUploadDeps,
  type UploadEvidenceArgs,
} from "./dispute";

// `readDisputeEvidence` resolves each evidence URI via `fetchEvidence` (Arweave);
// stub it so the reader test stays a pure on-chain-scan unit (mirrors how
// `purchases.test.ts` stubs the network). Spread the real module so every other
// export stays intact.
vi.mock("@/lib/arweave/fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/arweave/fetch")>();
  return { ...actual, fetchEvidence: vi.fn() };
});

// `uploadEvidenceArtifact` funds the burner's Turbo balance and uploads via the
// real `@/lib/publish` network seams; stub just those (keep `buildEvidence` /
// `evidenceToBytes` real so their unit tests above still hit the real impl).
vi.mock("@/lib/publish", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/publish")>();
  return {
    ...actual,
    getCost: vi.fn(),
    getBalance: vi.fn(),
    wincToWei: vi.fn(),
    getTurboPaymentWallet: vi.fn(),
    buildTopUpTx: vi.fn(),
    submitFundTransaction: vi.fn(),
    signSingleDataItem: vi.fn(),
    uploadDataItem: vi.fn(),
  };
});

vi.mock("@/lib/burner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/burner")>();
  return { ...actual, createBurnerBroadcaster: vi.fn() };
});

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
    voteDeadline: OPEN, // vote window open by default (voting still live)
    votedThisRound: 0,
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

  describe("InDispute (M2 party-driven finalize)", () => {
    const base = { status: ESCROW_STATUS.InDispute };

    it("voting still live (window open, < 3 votes) → none (evidence is the only — secondary — option)", () => {
      expect(availableAction(input({ ...base }))).toBe("none");
    });

    it("all three jurors voted → finalizeRuling (round already decryptable)", () => {
      expect(availableAction(input({ ...base, votedThisRound: 3 }))).toBe("finalizeRuling");
    });

    it("vote window closed (< 3 votes) → finalizeRuling (requestFinalize then finalize)", () => {
      expect(availableAction(input({ ...base, voteDeadline: CLOSED, votedThisRound: 1 }))).toBe(
        "finalizeRuling"
      );
    });

    it("is role-agnostic — finalize is permissionless (offered to the seller too)", () => {
      expect(
        availableAction(input({ ...base, votedThisRound: 3, isBuyer: false, isSeller: true }))
      ).toBe("finalizeRuling");
    });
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

  describe("AwaitingBuyerDecision — M1 seller claim", () => {
    const base = { status: ESCROW_STATUS.AwaitingBuyerDecision, ...asSeller };

    it("open window → none (raises are buyer-only; the claim isn't offered before the deadline)", () => {
      // disputeDeadline = OPEN (default): the window hasn't lapsed yet.
      expect(availableAction(input({ ...base }))).toBe("none");
    });

    it("window lapsed → claimPassedDeadline (seller claims the un-disputed payment)", () => {
      expect(availableAction(input({ ...base, disputeDeadline: CLOSED }))).toBe("claimPassedDeadline");
    });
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

describe("canStillAppeal — the rounds-left rule shared by the CTA guard and CourtProgress copy", () => {
  it("true while appeals remain (rounds 0, 1), false at the terminal round (2)", () => {
    expect(canStillAppeal(0)).toBe(true);
    expect(canStillAppeal(1)).toBe(true);
    expect(canStillAppeal(2)).toBe(false);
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

  it("reads a buyer-abandoned default verdict differently to BOTH parties (D5)", () => {
    // `wasAbandoned` only flips the non-fallback publisher-won branch. The buyer
    // sees "you abandoned"; the publisher "the buyer abandoned" — never the plain
    // "publisher won" / "you won" copy.
    const buyer = disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedPublisherWon, false, true, true);
    const seller = disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedPublisherWon, false, false, true);
    expect(buyer).toMatch(/by default/i);
    expect(buyer).toMatch(/you abandoned/i);
    expect(seller).toMatch(/by default/i);
    expect(seller).toMatch(/buyer abandoned/i);
    expect(buyer).not.toBe(seller);
    // A contested seller-win (wasAbandoned=false) keeps the existing copy.
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedPublisherWon, false, true, false)).toMatch(
      /publisher won/i
    );
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedPublisherWon, false, false, false)).toMatch(
      /you won/i
    );
    // The 50/50 fallback wins over abandonment (mutually exclusive on-chain, but
    // assert the branch order) and stays role-neutral.
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedPublisherWon, true, true, true)).toMatch(
      /50\/50/
    );
    // Abandonment never relabels a buyer-won verdict.
    expect(disputeOutcomeLabel(ESCROW_STATUS.DisputeEndedBuyerWon, false, true, true)).toMatch(
      /you were refunded/i
    );
  });
});

describe("isAbandonment — round-0 default-finalization vs contested seller-win (D5)", () => {
  // `currentRuling` is the discriminator: a buyer-abandoned round-0 dispute keeps
  // the court's `finalRuling` at 0 (None) — the no-majority round was never
  // overturned — whereas a contested seller-win records ruling 1.
  function ab(overrides: Partial<AbandonmentInput>): AbandonmentInput {
    return {
      status: ESCROW_STATUS.DisputeEndedPublisherWon,
      isFallback: false,
      appealRound: 0,
      currentRuling: RULING.None,
      ...overrides,
    };
  }

  it("true only for a round-0, non-fallback, no-majority publisher-won verdict", () => {
    expect(isAbandonment(ab({}))).toBe(true);
  });

  it("false for a contested SellerWins majority (currentRuling === 1)", () => {
    expect(isAbandonment(ab({ currentRuling: RULING.SellerWins }))).toBe(false);
  });

  it("false for the 50/50 fallback (no-majority after appeals, isFallback)", () => {
    // Fallback reaches DisputeEndedPublisherWon with isFallback true at round ≥1.
    expect(isAbandonment(ab({ isFallback: true, appealRound: 1 }))).toBe(false);
  });

  it("false once an appeal happened (appealRound > 0 is fallback territory)", () => {
    expect(isAbandonment(ab({ appealRound: 1 }))).toBe(false);
  });

  it("false for a buyer-won verdict and for any non-terminal status", () => {
    expect(isAbandonment(ab({ status: ESCROW_STATUS.DisputeEndedBuyerWon, currentRuling: RULING.BuyerWins }))).toBe(
      false
    );
    expect(isAbandonment(ab({ status: ESCROW_STATUS.InDispute }))).toBe(false);
    expect(isAbandonment(ab({ status: ESCROW_STATUS.AwaitingRetrial }))).toBe(false);
  });

  it("accepts a full CourtState shape structurally (the production call site)", () => {
    // DisputeHistory passes the whole CourtState — assert the extra fields don't
    // break the predicate (structural typing).
    const courtLike = {
      status: ESCROW_STATUS.DisputeEndedPublisherWon,
      isFallback: false,
      appealRound: 0,
      currentRuling: RULING.None,
      escrowId: 9n,
      disputeId: 3n,
      votedThisRound: 0,
      rulingHistory: [{ round: 0, ruling: 0 }],
    };
    expect(isAbandonment(courtLike)).toBe(true);
  });
});

describe("isResolvedDispute", () => {
  it("is true only for the two terminal dispute statuses", () => {
    expect(isResolvedDispute(ESCROW_STATUS.DisputeEndedBuyerWon)).toBe(true);
    expect(isResolvedDispute(ESCROW_STATUS.DisputeEndedPublisherWon)).toBe(true);
  });

  it("is false for active / pre-terminal statuses (the live-dispute path owns those)", () => {
    for (const status of [
      ESCROW_STATUS.AwaitingBuyerDecision,
      ESCROW_STATUS.Reviewed,
      ESCROW_STATUS.ChallengePeriodEnded,
      ESCROW_STATUS.InDispute,
      ESCROW_STATUS.AwaitingRetrial,
      ESCROW_STATUS.AwaitingFinalization,
    ]) {
      expect(isResolvedDispute(status)).toBe(false);
    }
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

  it("maps a Turbo evidence-upload failure to retry-oriented copy", () => {
    expect(
      friendlyDisputeError(
        new Error(
          "Turbo upload https://upload.ardrive.io/v1/tx/ethereum -> HTTP 200 but no valid data-item id in response body: Data item ... is not valid"
        )
      )
    ).toMatch(/retry in a moment/i);
    expect(
      friendlyDisputeError(
        new Error("Turbo upload https://upload.ardrive.io/v1/tx/ethereum -> HTTP 402: insufficient balance")
      )
    ).toMatch(/retry in a moment/i);
  });

  it("does NOT map the Turbo credit-timeout message to the upload copy", () => {
    expect(
      friendlyDisputeError(
        new Error("Turbo credit didn't arrive in time — the top-up is on-chain; retry the upload shortly.")
      )
    ).toMatch(/credit didn't arrive/i);
  });
});

// ---------------------------------------------------------------------------
// uploadEvidenceArtifact — the credit-wait exits on the UN-buffered cost.
// Regression: the poll used to gate on the +10% buffered `targetWinc`. Turbo
// credits back at its own server rate (a lossy winc→wei→winc round-trip), so the
// balance settles in [neededWinc, targetWinc) — it covers the real cost but
// never reaches the buffer. Pre-fix this looped 48× and threw "Turbo credit
// didn't arrive in time"; post-fix it exits on the first poll. Mirrors the
// publish path (`publish/upload.ts`).
// ---------------------------------------------------------------------------

describe("uploadEvidenceArtifact — credit-wait exits on the un-buffered cost", () => {
  const getCostMock = vi.mocked(getCost);
  const getBalanceMock = vi.mocked(getBalance);
  const wincToWeiMock = vi.mocked(wincToWei);
  const getTurboPaymentWalletMock = vi.mocked(getTurboPaymentWallet);
  const buildTopUpTxMock = vi.mocked(buildTopUpTx);
  const submitFundTransactionMock = vi.mocked(submitFundTransaction);
  const signSingleDataItemMock = vi.mocked(signSingleDataItem);
  const uploadDataItemMock = vi.mocked(uploadDataItem);
  const createBurnerBroadcasterMock = vi.mocked(createBurnerBroadcaster);

  const ADDR = "0x1111111111111111111111111111111111111111" as const;

  function makeDeps(): BurnerUploadDeps {
    return {
      burner: { address: ADDR, privateKeyHex: "0xabc", ethereumSigner: {} },
      chainId: SEPOLIA,
      walletAddr: ADDR,
      walletChain: {},
      walletClient: { sendTransaction: vi.fn() },
      publicClient: {
        estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas: 1n })),
        // Plenty of burner ETH → the wallet→burner L1 top-up branch is skipped.
        getBalance: vi.fn(async () => 10n ** 18n),
        waitForTransactionReceipt: vi.fn(async () => ({})),
      },
    } as unknown as BurnerUploadDeps;
  }

  const args: UploadEvidenceArgs = {
    fileBytes: new Uint8Array([4, 5, 6]),
    fileName: "receipt.pdf",
    contentType: "application/pdf",
    statement: "item never arrived",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // neededWinc = 1000 → targetWinc = ceil(1000 × 1.1) = 1100.
    getCostMock.mockResolvedValue({ winc: 1000n });
    // 1st read = pre-fund (empty → funds); poll reads land in [1000, 1100):
    // covers the cost, short of the buffer. The OLD gate (≥ 1100) never exits.
    getBalanceMock.mockResolvedValueOnce({ winc: 0n }).mockResolvedValue({ winc: 1050n });
    wincToWeiMock.mockResolvedValue(10n);
    getTurboPaymentWalletMock.mockResolvedValue({ ethereum: ADDR } as never);
    buildTopUpTxMock.mockReturnValue({ to: ADDR, value: 10n, data: "0x" } as never);
    submitFundTransactionMock.mockResolvedValue(undefined as never);
    signSingleDataItemMock.mockResolvedValue({
      id: "DATA_ITEM_ID",
      byteCount: 200_000,
      signedBytes: new Uint8Array([1, 2, 3]),
    } as never);
    uploadDataItemMock.mockResolvedValue({
      id: "DATA_ITEM_ID",
      winc: "0",
      dataCaches: [],
      fastFinalityIndexes: [],
    } as never);
    createBurnerBroadcasterMock.mockResolvedValue({
      send: vi.fn(async () => ({ hash: "0xhash" })),
    } as never);
  });

  it("resolves once the credit covers neededWinc, without waiting for the buffer", async () => {
    await expect(uploadEvidenceArtifact(args, makeDeps())).resolves.toMatchObject({
      evidenceURI: expect.stringContaining("DATA_ITEM_ID"),
    });
    // Both data items (artifact + evidence JSON) reached the uploader.
    expect(uploadDataItemMock).toHaveBeenCalledTimes(2);
    // The poll exited on its first balance read (1050 ≥ 1000) — no spin.
    expect(getBalanceMock).toHaveBeenCalledTimes(2); // pre-fund check + one poll
  });
});

// ---------------------------------------------------------------------------
// readDisputeEvidence — bounded, escrow-scoped emit-only scan (M23.9).
// ---------------------------------------------------------------------------

const SEPOLIA = 11155111;
// The live per-chain floor, imported so the mocked heads/sale blocks (floor-
// relative below) track a redeploy's bump instead of stranding under it (M28).
const SEPOLIA_FLOOR = COPY_PURCHASED_FROM_BLOCK[SEPOLIA];
const BUYER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;
const SELLER = "0xcccccccccccccccccccccccccccccccccccccccc" as const;
const COURT = "0xdddddddddddddddddddddddddddddddddddddddd" as const;
const URI_A = "https://arweave.net/EVIDENCE_A";
const URI_B = "https://arweave.net/EVIDENCE_B";

interface EvidenceLog {
  args: { _arbitrator: string; _evidenceGroupID: bigint; _party: string; _evidence: string };
  blockNumber: bigint;
}
function evidenceLog(party: string, uri: string, blockNumber: bigint, group = 7n): EvidenceLog {
  return { args: { _arbitrator: COURT, _evidenceGroupID: group, _party: party, _evidence: uri }, blockNumber };
}

function makeEvidenceClient(opts: {
  itemIdx?: bigint;
  buyer?: string;
  saleBlock?: bigint;
  saleBlockError?: "missing" | "transient";
  logs?: EvidenceLog[];
  head?: bigint;
}): PublicClient {
  return {
    getBlockNumber: vi.fn(async () => opts.head ?? SEPOLIA_FLOOR + 5_000n),
    getLogs: vi.fn(async () => opts.logs ?? []),
    readContract: vi.fn(async (params: { functionName: string }) => {
      const { functionName } = params;
      if (functionName === "getEscrow") {
        return { itemIdx: opts.itemIdx ?? 5n, buyer: opts.buyer ?? BUYER };
      }
      if (functionName === "buyerToBlockNumberAtSale") {
        if (opts.saleBlockError === "missing") {
          throw new Error('execution reverted: buyerToBlockNumberAtSale returned no data ("0x")');
        }
        if (opts.saleBlockError === "transient") {
          throw new Error("HTTP request failed: 429 Too Many Requests");
        }
        return opts.saleBlock ?? 0n;
      }
      throw new Error(`unexpected read ${functionName}`);
    }),
  } as unknown as PublicClient;
}

const fetchEvidenceMock = vi.mocked(fetchEvidence);

describe("readDisputeEvidence", () => {
  beforeEach(() => {
    fetchEvidenceMock.mockReset();
  });

  it("scans from the sale block and filters by the escrow's indexed _evidenceGroupID", async () => {
    const saleBlock = SEPOLIA_FLOOR + 2_000n;
    const client = makeEvidenceClient({
      itemIdx: 5n,
      buyer: BUYER,
      saleBlock,
      head: saleBlock + 100n,
      logs: [evidenceLog(BUYER, URI_A, saleBlock + 1n), evidenceLog(SELLER, URI_B, saleBlock + 2n)],
    });
    fetchEvidenceMock.mockImplementation(async (uri: string) => ({
      name: uri === URI_A ? "Buyer claim" : "Seller rebuttal",
      description: "see attached",
      fileURI: "https://arweave.net/FILE",
    }));

    const entries = await readDisputeEvidence(7n, { publicClient: client, chainId: SEPOLIA });

    // (a) lower bound = the sale block; (b) escrow-scoped via the indexed filter.
    const call = vi.mocked(client.getLogs).mock.calls[0][0] as { args: unknown; fromBlock: bigint };
    expect(call.fromBlock).toBe(saleBlock);
    expect(call.args).toEqual({ _evidenceGroupID: 7n });

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ party: BUYER, evidenceURI: URI_A });
    expect(entries[0].evidence).toEqual({
      name: "Buyer claim",
      description: "see attached",
      fileURI: "https://arweave.net/FILE",
    });
    expect(entries[1]).toMatchObject({ party: SELLER, evidenceURI: URI_B });
  });

  it("falls back to COPY_PURCHASED_FROM_BLOCK[sepolia] when buyerToBlockNumberAtSale is missing", async () => {
    const client = makeEvidenceClient({
      saleBlockError: "missing",
      head: SEPOLIA_FLOOR + 100n,
      logs: [],
    });

    await readDisputeEvidence(7n, { publicClient: client, chainId: SEPOLIA });

    const call = vi.mocked(client.getLogs).mock.calls[0][0] as { fromBlock: bigint };
    expect(call.fromBlock).toBe(SEPOLIA_FLOOR);
  });

  it("rethrows a transient sale-block read error instead of falling back to the floor", async () => {
    const client = makeEvidenceClient({ saleBlockError: "transient" });
    await expect(
      readDisputeEvidence(7n, { publicClient: client, chainId: SEPOLIA }),
    ).rejects.toThrow(/HTTP request failed/);
    expect(client.getLogs).not.toHaveBeenCalled();
  });

  it("tolerates a per-item fetch failure — keeps the row with its raw URI, evidence null", async () => {
    const saleBlock = SEPOLIA_FLOOR + 2_000n;
    const client = makeEvidenceClient({
      saleBlock,
      head: saleBlock + 100n,
      logs: [evidenceLog(BUYER, URI_A, saleBlock + 1n)],
    });
    fetchEvidenceMock.mockRejectedValue(new Error("instant gateway exhausted"));

    const entries = await readDisputeEvidence(7n, { publicClient: client, chainId: SEPOLIA });

    expect(entries).toHaveLength(1);
    expect(entries[0].evidenceURI).toBe(URI_A);
    expect(entries[0].evidence).toBeNull();
  });
});
