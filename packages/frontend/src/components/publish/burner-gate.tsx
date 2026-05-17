// Publish-page burner-gate placeholder for M2.
//
// In M2 this gate is intentionally non-blocking: it surfaces the same
// `DeriveBurnerButton` rendered in the connect-wallet modal so users on
// the publish page can derive without backtracking. M13 promotes it
// into an overlay that disables the form until a burner is cached.
//
// Visibility:
//   - Renders nothing when no wallet is connected (publish page already
//     shows its own connect prompt in that case).
//   - Renders nothing when a burner is already cached AND we are on a
//     chain that supports FHE writes — the gate is purely a prompt, and
//     showing the burner address belongs to the connect modal until M13.
//   - On unsupported chains the inline button renders disabled with a
//     small explanation; the publish page itself already shows the
//     "FHE writes only on Sepolia" banner so we don't repeat it here.

import { useChain } from "../providers/chain-provider";
import { useWallet } from "../providers/viem-wallet-provider";
import { useBurner } from "@/lib/burner";
import { featuresFor } from "@/lib/chain-config";
import { DeriveBurnerButton } from "../wallet/derive-burner-button";

export function BurnerGate() {
  const { isConnected } = useWallet();
  const { chain } = useChain();
  const { isCached } = useBurner();

  if (!isConnected) return null;

  const fheEnabled = featuresFor(chain.id).fheWritesEnabled;

  console.log(isCached, fheEnabled);

  // Once a burner is cached on a supported chain, hide the placeholder
  // entirely — M13 will replace this with a real overlay state.
  if (isCached && fheEnabled) return null;

  return (
    <div className="alert alert-info mt-2 mb-4 flex flex-col items-start gap-3">
      <div>
        <h6 className="m-0">Burner not derived</h6>
        <small className="text-base-content/70">
          You need a derived burner to publish on Sepolia. M2 placeholder — the form below is
          intentionally still active; the gate becomes a real overlay in M13.
        </small>
      </div>
      <DeriveBurnerButton variant="inline" ctaLabel="Derive burner to publish" />
    </div>
  );
}
