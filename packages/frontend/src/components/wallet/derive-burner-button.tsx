// Shared "Derive burner" CTA reused by:
//   - the connect-wallet modal (under the wallet-address row)
//   - the publish page's `BurnerGate` placeholder (M2 surface; M13 will
//     promote it into a real overlay that disables the form).
//
// Behavior driven by `useBurner()`:
//   - `!isSupportedChain` (Mainnet / Hardhat): render the button disabled
//     with an explanatory line. Acceptance criterion in the roadmap is
//     "the CTA is not interactable per isSupportedChain"; we keep the
//     control visible so users on the wrong chain see *why* they can't
//     derive.
//   - `isCached`: render the burner address in the same visual style as
//     the wallet-address row so the modal feels symmetric.
//   - default: render the active "Derive burner" button; clicking it
//     triggers `derive()` (eth_signTypedData_v4 prompt).
//
// We deliberately do NOT auto-derive on mount — derivation is a user-
// initiated action surfaced from this CTA per the spec ("Burner gate"
// section: the user clicks the CTA, which triggers wallet prompt #1).

import { useState } from "preact/hooks";
import { useWallet } from "../providers/viem-wallet-provider";
import { useBurner } from "@/lib/burner";

interface DeriveBurnerButtonProps {
  /** Visual variant.
   *  - `card`: address card + button, used in the connect modal.
   *  - `inline`: compact button + inline burner address, used in the
   *    publish-page gate placeholder. */
  variant?: "card" | "inline";
  /** Optional label override for the call-to-action. */
  ctaLabel?: string;
}

export function DeriveBurnerButton({
  variant = "card",
  ctaLabel = "Derive burner",
}: DeriveBurnerButtonProps) {
  const { address: walletAddress, isConnected } = useWallet();
  const { burner, isDeriving, error, isCached, isSupportedChain, derive } = useBurner();
  const [pressed, setPressed] = useState(false);

  // Nothing useful to show until the wallet is connected. The connect
  // modal's "Already connected" branch already gates this; rendering null
  // also keeps the gate-placeholder on the publish page invisible when
  // disconnected (the publish page already shows its own "Connect wallet"
  // prompt).
  if (!isConnected || !walletAddress) return null;

  async function onClick() {
    setPressed(true);
    try {
      await derive();
    } catch {
      // Errors are already surfaced through `useBurner().error`. We
      // also keep `pressed` true so a returning user can see the error
      // without it flashing past.
    }
  }

  // --- Address-card variant (modal) ----------------------------------------
  if (variant === "card") {
    return (
      <div className="mt-4 space-y-3">
        <div className="flex items-center justify-between">
          <small className="text-base-content/60 uppercase tracking-wide">Burner</small>
          {!isSupportedChain && (
            <small className="text-warning">Not supported on this chain</small>
          )}
        </div>

        {isCached && burner ? (
          <div className="bg-base-200 p-4 rounded-lg">
            <p className="p-0 font-mono break-all text-sm">{burner.address}</p>
          </div>
        ) : (
          <button
            type="button"
            className="btn btn-outline btn-primary w-full"
            onClick={onClick}
            disabled={!isSupportedChain || isDeriving}
            aria-busy={isDeriving}
          >
            {isDeriving ? (
              <>
                <span className="loading loading-spinner loading-sm" />
                <h6>Waiting for wallet signature...</h6>
              </>
            ) : (
              <h6>{ctaLabel}</h6>
            )}
          </button>
        )}

        {!isSupportedChain && (
          <small className="block text-base-content/60">
            Burner derivation is only meaningful on chains where browser-side FHE writes are
            enabled. Switch to Sepolia to derive.
          </small>
        )}

        {pressed && error && (
          <div className="alert alert-error">
            <span className="text-xs break-words">{error.message}</span>
          </div>
        )}
      </div>
    );
  }

  // --- Inline variant (publish gate placeholder) ---------------------------
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {isCached && burner ? (
          <div className="font-mono text-sm break-all">
            <span className="text-base-content/60 mr-2">Burner:</span>
            {burner.address}
          </div>
        ) : (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={onClick}
            disabled={!isSupportedChain || isDeriving}
            aria-busy={isDeriving}
          >
            {isDeriving ? (
              <>
                <span className="loading loading-spinner loading-xs" />
                Waiting for signature...
              </>
            ) : (
              ctaLabel
            )}
          </button>
        )}
        {!isSupportedChain && (
          <small className="text-warning">
            Burner derivation requires a chain with FHE writes enabled (Sepolia).
          </small>
        )}
      </div>
      {pressed && error && (
        <small className="text-error break-words">{error.message}</small>
      )}
    </div>
  );
}
