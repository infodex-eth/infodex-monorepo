// Barrel for `src/lib/purchase/` — the buyer-side counterpart to
// `src/lib/publish/`. Single import point for the B1 buy + receive flow.
// (`dispute.ts` / B3 and `purchases.ts` / B2 are out of this milestone's scope.)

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
  RATING_MIN,
  RATING_MAX,
  readEscrow,
  approveDelivery,
  findMyPurchase,
  COPY_PURCHASED_EVENT,
  COPY_PURCHASED_FROM_BLOCK,
} from "./escrow";
export type { EscrowData, ApproveDeliveryArgs, MyPurchase } from "./escrow";

export { findMyPurchases } from "./purchases";
export type { MyPurchaseRow } from "./purchases";

export { usePurchaseFlow } from "./use-purchase-flow";
export type { BuyerPhase, UsePurchaseFlow } from "./use-purchase-flow";

// Re-exported for convenience: the receive pipeline the buyer reuses verbatim.
export { recoverPrivateFile } from "@/lib/publish";
export type { FheSignTypedDataFn, RecoverPrivatePhase } from "@/lib/publish";
