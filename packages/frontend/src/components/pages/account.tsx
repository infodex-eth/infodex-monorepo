import { useWallet } from "../providers/viem-wallet-provider";
import type { ComponentChildren } from "preact";
import { Link } from "wouter-preact";

export default function AccountPageLayout({ children }: { children: ComponentChildren }) {
  const { initializing, isConnected, address } = useWallet();

  return (
    <div class="flex flex-col gap-4">
      <div class="flex items-center justify-between gap-3">
        <h1 class="m-0">Account</h1>
        {isConnected && address && (
          <Link href={`/user/${address}`} class="btn btn-sm btn-secondary no-underline">
            View my page
          </Link>
        )}
      </div>
      {!isConnected && !initializing && (
        <p class="text-sm text-base-content/70 m-0">
          Connect your wallet to view account details and manage your published listings.
        </p>
      )}
      <div role="tablist" class="tabs tabs-lift">
        <Link
          to="/account/published"
          role="tab"
          className={(active) => `no-underline tab ${active && "tab-active"}`}
        >
          Published
        </Link>
        <Link
          to="/account/purchased"
          role="tab"
          className={(active) => `no-underline tab ${active && "tab-active"}`}
        >
          Purchased
        </Link>
      </div>

      {children}
    </div>
  );
}
