// Raise-dispute modal (B3). Wallet-direct — one popup sends
// `raiseDispute(escrowId, Small)` with the snapshotted stake. v1 offers the
// Small court only, so there is no tier picker to revert on.

import { formatEther } from "viem";

export interface RaiseDisputeModalProps {
  readonly snapshotCourtCostWei: bigint;
  readonly snapshotDeterrenceWei: bigint;
  readonly busy: boolean;
  readonly error?: string | null;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}

export function RaiseDisputeModal({
  snapshotCourtCostWei,
  snapshotDeterrenceWei,
  busy,
  error,
  onConfirm,
  onClose,
}: RaiseDisputeModalProps) {
  const total = snapshotCourtCostWei + snapshotDeterrenceWei;
  return (
    <div class="modal modal-open">
      <div class="modal-box max-w-lg">
        <h3 class="font-bold text-lg m-0">Raise a dispute</h3>
        <p class="text-sm text-base-content/80 mt-2">
          This opens a Small fast-lane dispute. The court — the admin plus two AI oracles — votes
          within 24h. You stake the same amount the publisher committed when they listed, so neither
          side is favoured.
        </p>
        <div class="bg-base-200 rounded-box p-3 text-sm mt-3 space-y-1">
          <div class="flex justify-between">
            <span>Court cost</span>
            <span class="font-mono">{formatEther(snapshotCourtCostWei)} ETH</span>
          </div>
          <div class="flex justify-between">
            <span>Deterrence</span>
            <span class="font-mono">{formatEther(snapshotDeterrenceWei)} ETH</span>
          </div>
          <div class="flex justify-between font-semibold border-t border-base-300 pt-1">
            <span>You stake</span>
            <span class="font-mono">{formatEther(total)} ETH</span>
          </div>
        </div>
        <div class="alert alert-info text-sm mt-3">
          <span>
            v1 runs the Small court only. If the court rules for you, your stake is refunded; if it
            rules for the publisher, you forfeit it.
          </span>
        </div>
        <div class="alert alert-warning text-sm mt-2">
          <span>
            Raising a dispute grants the court (the admin plus two AI oracles) decryption access to
            this listing's content so jurors can rule — and in v1 that access is{" "}
            <span class="font-semibold">permanent</span>, never revoked after the dispute closes.
          </span>
        </div>
        {error && (
          <div class="alert alert-error text-sm mt-2">
            <span>{error}</span>
          </div>
        )}
        <div class="modal-action">
          <button type="button" class="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" class="btn btn-error" onClick={onConfirm} disabled={busy}>
            {busy ? (
              <>
                <span class="loading loading-spinner loading-xs" />
                Raising…
              </>
            ) : (
              "Raise dispute"
            )}
          </button>
        </div>
      </div>
      <div class="modal-backdrop" onClick={busy ? undefined : onClose} />
    </div>
  );
}
