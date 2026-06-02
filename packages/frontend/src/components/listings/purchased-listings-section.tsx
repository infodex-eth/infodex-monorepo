// "Purchased" account-page section (B2).
//
// Lists every listing the connected wallet has bought (via `findMyPurchases` —
// CopyPurchased logs grouped by listing), each with its live escrow status. A
// purchase still awaiting the buyer's decision gets a prominent "Receive /
// Approve" deep-link to the listing page, where `usePurchaseFlow` restores the
// exact phase (decrypt / approve) — no duplication of the purchase state
// machine here. Reads only; buying / receiving happen on the listing page and
// are Sepolia-only, so this gates on `featuresFor(chainId).fheWritesEnabled`
// like MyListingsSection (and skips the log scan elsewhere).

import { useEffect, useState } from "preact/hooks";
import { Link } from "wouter-preact";
import { hexToString } from "viem";

import { featuresFor } from "@/lib/chain-config";
import {
  ESCROW_STATUS,
  escrowStatusLabel,
  findMyPurchases,
  type MyPurchaseRow,
} from "@/lib/purchase";

import { useChain } from "../providers/chain-provider";
import { useViem } from "../providers/viem-provider";
import { useWallet } from "../providers/viem-wallet-provider";

export function PurchasedListingsSection() {
  const { chain } = useChain();
  const publicClient = useViem();
  const { isConnected, address } = useWallet();
  const features = featuresFor(chain.id);

  const [rows, setRows] = useState<readonly MyPurchaseRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();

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
        const found = await findMyPurchases(
          { walletAddr: address },
          { publicClient, chainId: chain.id }
        );
        if (!cancelled) setRows(found);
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
  }, [publicClient, address, chain.id, features.fheWritesEnabled]);

  if (!isConnected) {
    return (
      <section>
        <h4 class="m-0 mb-2">Purchased</h4>
        <p class="text-sm text-base-content/70 m-0">
          Connect a wallet to view listings you've purchased.
        </p>
      </section>
    );
  }

  return (
    <section>
      <h4 class="m-0 mb-2">Purchased</h4>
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
          {loading && <p class="text-sm">Loading…</p>}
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
              <PurchasedRow key={row.listingIdx.toString()} row={row} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function PurchasedRow({ row }: { row: MyPurchaseRow }) {
  const { listingIdx, listing, escrow } = row;
  const href = `/listings/${listingIdx.toString()}`;
  const title = listing
    ? hexToString(listing.title).replace(/\0/g, "") || "Untitled"
    : `Listing #${listingIdx.toString()}`;
  const status = Number(escrow.status);
  const awaitingDecision = status === ESCROW_STATUS.AwaitingBuyerDecision;

  return (
    <div class="border border-base-300 rounded-box p-3 flex flex-col gap-2">
      <div class="flex items-start justify-between gap-2">
        <div>
          <h5 class="m-0">
            <Link href={href} class="no-underline hover:text-primary">
              {title}
            </Link>
          </h5>
          <div class="text-sm text-base-content/70">#{listingIdx.toString()}</div>
        </div>
        <span class={`badge badge-sm ${awaitingDecision ? "badge-warning" : "badge-ghost"}`}>
          {escrowStatusLabel(status)}
        </span>
      </div>
      {awaitingDecision && (
        <Link href={href} class="btn btn-primary btn-sm self-start no-underline">
          Receive / Approve →
        </Link>
      )}
    </div>
  );
}
