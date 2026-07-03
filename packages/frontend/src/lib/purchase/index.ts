// Barrel for `src/lib/purchase/` — the buyer-side counterpart to
// `src/lib/publish/`. Single import point for the buy + receive (B1),
// purchases-enumeration (B2), and dispute + appeal (B3) flows.

export { costWeiFor, buyListing } from "./buy";
export type { PurchaseWriteDeps, BuyListingArgs, BuyListingResult } from "./buy";

export {
  finalityDelta,
  isImmediateAccess,
  canRequestAccess,
  blocksUntilAccess,
  receivePhaseLabel,
  allowBuyerToAccess,
} from "./access";
export type { ReleaseStrategy, AllowAccessArgs } from "./access";

export {
  ESCROW_STATUS,
  escrowStatusLabel,
  canApproveDelivery,
  isValidRating,
  listingRatingAverage,
  escrowSelfRating,
  RATING_MIN,
  RATING_MAX,
  readEscrow,
  approveDelivery,
  findMyPurchase,
  COPY_PURCHASED_EVENT,
  COPY_PURCHASED_FROM_BLOCK,
} from "./escrow";
export type { EscrowData, ApproveDeliveryArgs, MyPurchase, ListingRating } from "./escrow";

export { findMyPurchases, findMyRatings } from "./purchases";
export type { MyPurchaseRow } from "./purchases";

export { findListingEscrows } from "./listing-escrows";
export type { ListingEscrow } from "./listing-escrows";

export { usePurchaseFlow } from "./use-purchase-flow";
export type { BuyerPhase, UsePurchaseFlow, CoverageInfo } from "./use-purchase-flow";

export {
  CourtTier,
  RULING,
  raiseDispute,
  submitEvidenceWrite,
  finalizeIfAppealWindowClosed,
  executeAppealFallback,
  triggerDefaultFinalization,
  claimPassedDeadline,
  encodeAppealCall,
  appealViaProxy,
  uploadEvidenceArtifact,
  findDisputeId,
  readCourtState,
  readDisputeEvidence,
  availableAction,
  canStillAppeal,
  canSubmitEvidence,
  appealValueFor,
  disputeOutcomeLabel,
  isResolvedDispute,
  isAbandonment,
  friendlyDisputeError,
} from "./dispute";
export type {
  RaiseDisputeArgs,
  BurnerUploadDeps,
  EvidenceUploadPhase,
  UploadEvidenceArgs,
  CourtState,
  RulingHistoryEntry,
  DisputeEvidenceEntry,
  DisputeAction,
  AvailableActionInput,
  AbandonmentInput,
} from "./dispute";

export { finalizeCourtRound } from "./finalize";
export type { FinalizeCourtRoundArgs } from "./finalize";

export { useDisputeFlow } from "./use-dispute-flow";
export type { DisputePhase, UseDisputeFlow, SubmitEvidenceInput } from "./use-dispute-flow";

// Re-exported for convenience: the receive pipeline the buyer reuses verbatim.
export { recoverPrivateFile, sniffContentType } from "@/lib/publish";
export type { FheSignTypedDataFn, RecoverPrivatePhase, RecoveredFile } from "@/lib/publish";
