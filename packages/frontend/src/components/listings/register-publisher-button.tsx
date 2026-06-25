// "Register as publisher" CTA for the pre-publish empty states (M25.2-fix).
//
// Surfaces on `/account/published` and the owner's own `/user/:self` when the
// wallet has no on-chain publisher record yet, so a new user can create one
// (and then set up a profile) before their first listing. Self-contained like
// `BurnerWithdraw`/`ClaimableBalance`: assembles its `PurchaseWriteDeps` from the
// providers and calls `registerSelfPublisher` WALLET-DIRECT. Renders nothing
// where writes aren't supported (non-Sepolia) or no wallet is connected — the
// host page's empty-state text still shows.

import { useState } from "preact/hooks";
import type { PublicClient } from "viem";

import { useChain } from "@/components/providers/chain-provider";
import { useViem } from "@/components/providers/viem-provider";
import { useWallet } from "@/components/providers/viem-wallet-provider";
import { featuresFor } from "@/lib/chain-config";
import { errMessage } from "@/lib/fmt";
import { registerSelfPublisher } from "@/lib/listings/register-publisher";
import { BusyButton } from "@/components/ui";

export function RegisterPublisherButton({ onRegistered }: { onRegistered: () => void }) {
  const client = useViem();
  const { wallet, address } = useWallet();
  const { chain } = useChain();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Writes are Sepolia-only and need a connected wallet — otherwise the page's
  // empty-state copy stands on its own.
  if (!featuresFor(chain.id).fheWritesEnabled || !wallet || !address) return null;

  const onClick = async () => {
    setError(null);
    setBusy(true);
    try {
      await registerSelfPublisher({
        walletClient: wallet,
        walletAddr: address,
        walletChain: chain,
        publicClient: client as unknown as PublicClient,
        chainId: chain.id,
      });
      onRegistered();
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="flex flex-col items-start gap-1">
      <BusyButton class="btn-primary btn-sm" busy={busy} onClick={onClick}>
        Register as publisher
      </BusyButton>
      {error && <small class="text-error">{error}</small>}
    </div>
  );
}
