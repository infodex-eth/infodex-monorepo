import { useWallet } from "../providers/viem-wallet-provider";
import { MyListingsSection } from "../listings/my-listings-section";

export default function AccountPage() {
  const { initializing, isConnected } = useWallet();

  return (
    <div class="flex flex-col gap-4">
      <h1 class="m-0">Account</h1>
      {!isConnected && !initializing && (
        <p class="text-sm text-base-content/70 m-0">
          Connect your wallet to view account details and manage your published listings.
        </p>
      )}
      <MyListingsSection />
    </div>
  );
}
