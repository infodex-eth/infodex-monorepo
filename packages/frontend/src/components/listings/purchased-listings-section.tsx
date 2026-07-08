// "Purchased" account-page section (B2).
//
// Lists every listing the connected wallet has bought (via `findMyPurchases` —
// CopyPurchased logs grouped by listing), each with its live escrow status,
// the price paid, and — while a purchase is still AwaitingBuyerDecision — a
// ticking 24h challenge-window countdown. Approve / re-download stay on the
// listing page: a deep-link hands off to `usePurchaseFlow`, which restores the
// exact phase, so the buyer state machine is not duplicated here. Dispute &
// appeal actions (B3) are handled per-row by `DisputeRowActions`.
//
// Reads only, and gated to Sepolia via `featuresFor(chainId).fheWritesEnabled`
// like MyListingsSection (the log scan is skipped elsewhere). Liveness is a
// client-side countdown (no RPC) plus a one-shot refetch when a window closes
// and an on-demand Refresh — there is no background polling.

import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { Link } from "wouter-preact";
import { formatEther, hexToString } from "viem";

import { featuresFor, rpcUrlsFor } from "@/lib/chain-config";
import { BusyButton, Card } from "@/components/ui";
import { warmFheInstance } from "@/lib/publish";
import {
  ESCROW_STATUS,
  escrowSelfRating,
  escrowStatusLabel,
  findMyPurchases,
  isResolvedDispute,
  type MyPurchaseRow,
} from "@/lib/purchase";

import { DisputeRowActions } from "../court/dispute-row-actions";
import { DisputeHistory } from "../court/dispute-history";
import { RatingBadge } from "./rating-badge";
import { useChain } from "../providers/chain-provider";
import { useViem } from "../providers/viem-provider";
import { useWallet } from "../providers/viem-wallet-provider";

/** Current UNIX time in seconds, ticking on `intervalMs`. Pure client clock —
 *  drives the live countdown without any RPC. */
function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** `secondsLeft` → "Hh Mm" / "Mm Ss"; non-positive → "window closed". */
function formatCountdown(secondsLeft: number): string {
  if (secondsLeft <= 0) return "window closed";
  const h = Math.floor(secondsLeft / 3600);
  const m = Math.floor((secondsLeft % 3600) / 60);
  const s = secondsLeft % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m ${s}s`;
}

/** DaisyUI badge modifier per escrow status — colour communicates state at a glance. */
function statusBadgeClass(status: number): string {
  switch (status) {
    case ESCROW_STATUS.AwaitingBuyerDecision:
      return "badge-warning";
    case ESCROW_STATUS.Reviewed:
    case ESCROW_STATUS.ChallengePeriodEnded:
    case ESCROW_STATUS.DisputeEndedBuyerWon:
      return "badge-success";
    case ESCROW_STATUS.InDispute:
      return "badge-error";
    case ESCROW_STATUS.AwaitingRetrial:
    case ESCROW_STATUS.AwaitingFinalization:
      return "badge-info";
    case ESCROW_STATUS.DisputeEndedPublisherWon:
    default:
      return "badge-ghost";
  }
}

export function PurchasedListingsSection() {
  const { chain } = useChain();
  const publicClient = useViem();
  const { isConnected, address } = useWallet();
  const features = featuresFor(chain.id);
  const now = useNow();

  const [rows, setRows] = useState<readonly MyPurchaseRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [refreshNonce, setRefreshNonce] = useState(0);
  const refetch = useCallback(() => setRefreshNonce((n) => n + 1), []);

  // Escrows whose window already crossed `now` and have triggered their one-shot
  // refetch — keyed by escrowId so a closed window never refetches twice.
  const triggered = useRef<Set<string>>(new Set());

  // Warm the FHE worker on mount so the buyer-side court actions (finalize's
  // `publicDecrypt`, receive's `userDecrypt`) don't pay the cold WASM +
  // public-key fetch inside the click. Chain-gated; fire-and-forget. Mirrors
  // `my-listings-section.tsx`'s warm for the seller surface.
  useEffect(() => {
    if (!features.fheWritesEnabled) return;
    const network = rpcUrlsFor(chain.id)[0];
    if (network) void warmFheInstance({ network, chainId: chain.id }).catch(() => {});
  }, [chain.id, features.fheWritesEnabled]);

  useEffect(() => {
    // CopyPurchased logs only exist where buying is enabled (Sepolia). Skip the
    // scan elsewhere — scanning mainnet from genesis would be slow and empty.
    if (!address || !features.fheWritesEnabled) {
      setRows([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    (async () => {
      try {
        // The buyer's own rating rides IN the escrows this already multicalls
        // (`ratingPlusOne`, M27) — the companion `EscrowCompleted` ratings
        // scan is gone (M28), so the load is getter-reads only.
        const found = await findMyPurchases(
          { walletAddr: address },
          { publicClient, chainId: chain.id }
        );
        if (cancelled) return;
        setRows(found);
        // Seed already-closed windows so the zero-crossing effect only fires for
        // windows that close while the buyer is watching (not on every mount).
        const t = Math.floor(Date.now() / 1000);
        for (const row of found) {
          if (Number(row.escrow.disputeDeadline) <= t) {
            triggered.current.add(row.escrowId.toString());
          }
        }
      } catch (err) {
        console.error("PurchasedListingsSection: read failed", err);
        if (!cancelled) setError("Couldn't load your purchases — try again shortly.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [publicClient, address, chain.id, features.fheWritesEnabled, refreshNonce]);

  // One-shot refetch the moment an in-window purchase's 24h deadline passes —
  // captures the window-closed boundary and a seller `claimPassedDeadline` that
  // often lands right at expiry. (No auto-settle exists on-chain, so the status
  // may legitimately still read AwaitingBuyerDecision afterwards.)
  useEffect(() => {
    for (const row of rows) {
      if (Number(row.escrow.status) !== ESCROW_STATUS.AwaitingBuyerDecision) continue;
      const key = row.escrowId.toString();
      if (now >= Number(row.escrow.disputeDeadline) && !triggered.current.has(key)) {
        triggered.current.add(key);
        refetch();
      }
    }
  }, [now, rows, refetch]);

  if (!isConnected) {
    return (
      <section>
        <h4 class="m-0 mb-2">Purchased listings</h4>
        <p class="text-sm text-base-content/70 m-0">
          Connect a wallet to view listings you've purchased.
        </p>
      </section>
    );
  }

  return (
    <section>
      <div class="flex items-center justify-between gap-2 mb-2">
        <h4 class="m-0">Purchased listings</h4>
        {features.fheWritesEnabled && (
          <BusyButton busy={loading} class="btn-sm btn-secondary" onClick={refetch}>
            Refresh
          </BusyButton>
        )}
      </div>
      {!features.fheWritesEnabled && (
        <div class="alert alert-warning text-sm mb-2">
          <span>
            Purchases are made on Sepolia. Switch to Sepolia (Testnet) to view the listings you've
            bought.
          </span>
        </div>
      )}
      {features.fheWritesEnabled && (
        <>
          {loading && rows.length === 0 && <p class="text-sm">Loading…</p>}
          {error && (
            <div class="alert alert-error text-sm">
              <span>{error}</span>
            </div>
          )}
          {!loading && !error && rows.length === 0 && (
            <p class="text-sm text-base-content/70 m-0">You haven't purchased any listings yet.</p>
          )}
          <div class="flex flex-col gap-3">
            {rows.map((row) => (
              <PurchasedRow
                key={row.escrowId.toString()}
                row={row}
                now={now}
                refreshNonce={refreshNonce}
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function PurchasedRow({
  row,
  now,
  refreshNonce,
}: {
  row: MyPurchaseRow;
  now: number;
  refreshNonce: number;
}) {
  const { listingIdx, escrowId, listing, escrow } = row;
  // The buyer's own 0–10 rating for this escrow (D3), or undefined if unrated —
  // decoded from the escrow state already in the row (M28; no scan join).
  const rating = escrowSelfRating(escrow);
  const href = `/listings/${listingIdx.toString()}`;
  const title = listing
    ? hexToString(listing.title).replace(/\0/g, "") || "Untitled"
    : `Listing #${listingIdx.toString()}`;
  const status = Number(escrow.status);
  const priceLabel = escrow.amount === 0n ? "Free" : `${formatEther(escrow.amount)} ETH`;

  const awaitingDecision = status === ESCROW_STATUS.AwaitingBuyerDecision;
  const secondsLeft = Number(escrow.disputeDeadline) - now;
  const windowOpen = awaitingDecision && secondsLeft > 0;
  // The listing page restores a re-download ("Re-decrypt content") only for these
  // settled states (`usePurchaseFlow` → `settled`).
  const settled =
    status === ESCROW_STATUS.Reviewed || status === ESCROW_STATUS.ChallengePeriodEnded;
  // Mount the live dispute surface when the buyer can raise (open challenge
  // window) or while a dispute is ACTIVE (in dispute / retrial / awaiting
  // finalization). Resolved disputes (DisputeEnded*) are terminal — their
  // outcome is conveyed by the status badge, and live-polling court state for
  // every settled row makes a buyer's Purchased tab unscalable: each mounted row
  // fires a per-row court read on every refresh, so a long purchase history
  // saturates the RPC and stalls the tab (live-discovered, M16.4).
  const disputeActive =
    status === ESCROW_STATUS.InDispute ||
    status === ESCROW_STATUS.AwaitingRetrial ||
    status === ESCROW_STATUS.AwaitingFinalization;
  const showDispute = (awaitingDecision && windowOpen) || disputeActive;
  // A settled dispute (DisputeEnded*) keeps its outcome + round/evidence history
  // visible — mutually exclusive with the active path above. Lazy: the collapsed
  // outcome line renders from the row (no court read); the per-row court read
  // fires only on expand, so a long purchase history with many resolved disputes
  // stays scalable (M24.4).
  const resolved = isResolvedDispute(status);
  // A genuine 50/50 fallback lands the SAME status 6 as a publisher win —
  // `row.wasFallback` (read by findMyPurchases for terminal rows only) is what
  // separates them, else the badge would mislabel a split as "publisher won".
  const isSettledFallback =
    status === ESCROW_STATUS.DisputeEndedPublisherWon && row.wasFallback === true;
  const badgeLabel = isSettledFallback
    ? "Dispute ended — settled 50/50"
    : escrowStatusLabel(status);
  const badgeClass = isSettledFallback ? "badge-neutral" : statusBadgeClass(status);

  return (
    <Card class="p-3 flex flex-col gap-2" data-testid={`purchased-row-${escrowId.toString()}`}>
      <div class="flex items-start justify-between gap-2">
        <div>
          <h5 class="m-0">
            <Link href={href} class="no-underline hover:text-primary">
              {title}
            </Link>
          </h5>
          <div class="text-sm text-base-content/70">
            #{listingIdx.toString()} · {priceLabel}
            {rating != null && <RatingBadge selfRating={rating} class="ml-2" />}
          </div>
        </div>
        <span class={`badge badge-sm ${badgeClass}`}>{badgeLabel}</span>
      </div>

      {awaitingDecision && (
        <p class="text-base-content/70 p-0">
          {secondsLeft > 0 ? (
            <>
              You have <span class="font-bold">{formatCountdown(secondsLeft)}</span> to approve or
              raise a dispute
            </>
          ) : (
            "Challenge window closed — the seller can now claim payment."
          )}
        </p>
      )}

      {(awaitingDecision || (settled && listing)) && (
        <div class="flex flex-wrap items-center gap-2">
          {awaitingDecision && (
            <Link href={href} class="btn btn-primary btn-sm self-start no-underline">
              Receive / Approve
            </Link>
          )}
          {settled && listing && (
            <Link href={href} class="btn btn-neutral btn-sm self-start no-underline">
              Re-download
            </Link>
          )}
        </div>
      )}

      {showDispute && <DisputeRowActions row={row} now={now} refreshNonce={refreshNonce} />}

      {resolved && (
        <DisputeHistory
          escrowId={row.escrowId}
          status={status}
          isBuyer
          now={now}
          collapsedFallback={row.wasFallback}
        />
      )}
    </Card>
  );
}
