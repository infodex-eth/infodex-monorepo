import { Card, EmptyState } from "@/components/ui";
import { useChain } from "@/components/providers/chain-provider";

// Total-failure state for the listings feed (RPC-resilience track): every RPC
// attempt — the one automatic retry included — failed, so the feed has ZERO
// rows for a reason that is NOT "no listings exist". Rendering the plain
// "No listings yet" empty state here is a lie that made the 2026-07-08
// incident look like a wiped marketplace; this card says what actually
// happened and offers the recovery path (the cursor never advanced, so Retry
// resumes exactly where the walk stopped). Shared by ListingsPage and the
// home-page preview — "components over copies".

export default function ListingsFeedError({ onRetry }: { onRetry: () => void }) {
  const { chain } = useChain();
  return (
    <Card class="p-4">
      <EmptyState
        title={`Couldn't reach the ${chain.name} RPC`}
        hint="Listings are still on-chain — the public RPC endpoints just didn't answer. Retry now, or check back in a minute."
      >
        <button type="button" class="btn btn-primary btn-sm" onClick={onRetry}>
          Retry
        </button>
      </EmptyState>
    </Card>
  );
}
