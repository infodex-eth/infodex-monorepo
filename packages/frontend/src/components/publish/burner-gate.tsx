// Publish-page burner gate (M13).
//
// Form-disabling overlay rendered as a sibling to the publish form. The
// page wraps the form in a `<div class="relative">` and renders this
// component absolutely-positioned on top — when the gate is "blocking"
// the user cannot interact with the form. When the burner is cached on
// a chain that supports FHE writes the gate renders a small persistent
// success strip instead of unmounting (so the user can see at a glance
// which burner the publish will be attributed to, per spec
// "Pseudonymity caveat" — never advertise pseudonymity here).
//
// useBurner now subscribes to a module-level cache via
// `useSyncExternalStore` (see `lib/burner/use-burner.ts`) — deriving in
// the connect-wallet modal immediately re-renders this gate. Without
// that broadcast the overlay would never auto-dismiss after a
// modal-side derive.

import type { ComponentChildren } from "preact";
import { useChain } from "../providers/chain-provider";
import { useWallet } from "../providers/viem-wallet-provider";
import { useBurner } from "@/lib/burner";
import { featuresFor } from "@/lib/chain-config";
import { DeriveBurnerButton } from "../wallet/derive-burner-button";

export function BurnerGate() {
  const { isConnected, address } = useWallet();
  const { chain } = useChain();
  const { burner, isCached } = useBurner();
  const fheEnabled = featuresFor(chain.id).fheWritesEnabled;

  if (!isConnected) {
    return (
      <OverlayShell>
        <h6 class="m-0">Connect a wallet to publish</h6>
      </OverlayShell>
    );
  }

  if (!fheEnabled) {
    return (
      <OverlayShell>
        <h6 class="m-0">FHE writes are disabled on {chain.name}</h6>
        <small class="text-base-content/80">
          Browser-side encryption requires Zama's hosted relayer. Switch to{" "}
          <strong>Sepolia (Testnet)</strong> in the chain selector.
        </small>
      </OverlayShell>
    );
  }

  if (!isCached) {
    return (
      <OverlayShell>
        <h6 class="m-0">Derive a burner to publish</h6>
        <small class="text-base-content/80">
          You'll be asked to sign one EIP-712 typed-data message. This produces the burner key that
          signs every publish-side transaction on your behalf — your wallet only signs once to fund
          the listing.
        </small>
        <DeriveBurnerButton variant="inline" ctaLabel="Derive burner" />
      </OverlayShell>
    );
  }

  // Cached + FHE-enabled chain → render the persistent strip instead of an
  // overlay. The publish form below stays interactive.
  return (
    <div class="alert alert-success mt-2 mb-4 text-sm flex flex-col gap-2 items-start">
      {/* inline-block on the <code> makes the address wrap as a unit: it drops
          to its own line when it doesn't fit after the label (break-all then
          splits it on very narrow screens) but stays inline on desktop. The
          spans must NOT be text-nowrap — that forbids all line breaks and
          break-all never gets a chance, so the address just overflows. */}
      <span class="block m-0">
        Burner ready:{" "}
        <code class="inline-block font-mono break-all text-base-content/70">{burner?.address}</code>
      </span>
      {address && (
        <span class="block m-0">
          Authorised by wallet:{" "}
          <code class="inline-block font-mono break-all text-base-content/70">{address}</code>
        </span>
      )}
    </div>
  );
}

function OverlayShell({ children }: { children: ComponentChildren }) {
  return (
    <div
      class="absolute inset-0 z-10 bg-base-100/85 backdrop-blur-sm rounded-box flex items-center justify-center p-6"
      role="dialog"
      aria-label="Publish prerequisites"
    >
      <div class="max-w-md flex flex-col items-start gap-3 text-left">{children}</div>
    </div>
  );
}
