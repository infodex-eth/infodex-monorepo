import { useState } from "preact/hooks";
import { useWallet } from "../providers/viem-wallet-provider";
import { MyListingsSection } from "../listings/my-listings-section";
import { PurchasedListingsSection } from "../listings/purchased-listings-section";

type Tab = "published" | "purchased";

export default function AccountPage() {
  const { initializing, isConnected } = useWallet();
  const [tab, setTab] = useState<Tab>("published");

  return (
    <div class="flex flex-col gap-4">
      <h1 class="m-0">Account</h1>
      {!isConnected && !initializing && (
        <p class="text-sm text-base-content/70 m-0">
          Connect your wallet to view account details and manage your published listings.
        </p>
      )}
      <div role="tablist" class="tabs tabs-lift">
        <button
          type="button"
          role="tab"
          class={`tab ${tab === "published" ? "tab-active" : ""}`}
          onClick={() => setTab("published")}
        >
          Published
        </button>
        <button
          type="button"
          role="tab"
          class={`tab ${tab === "purchased" ? "tab-active" : ""}`}
          onClick={() => setTab("purchased")}
        >
          Purchased
        </button>
      </div>
      {tab === "published" ? <MyListingsSection /> : <PurchasedListingsSection />}
    </div>
  );
}
