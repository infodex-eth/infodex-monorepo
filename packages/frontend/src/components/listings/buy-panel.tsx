// Buyer purchase panel (B1) — lives on the listing-detail page, right under the
// price. Thin presentation over `usePurchaseFlow`: it renders the CTA for the
// current phase, the finality countdown, the decrypt + content viewer, the
// rating + approve controls, and the Sepolia capability gate. All business logic
// is in `lib/purchase/`.

import { useEffect, useMemo, useState } from "preact/hooks";
import { Link } from "wouter-preact";
import { formatEther, type ReadContractReturnType } from "viem";

import { FHEListingsGate } from "@/contracts";
import { costWeiFor, escrowStatusLabel, receivePhaseLabel, usePurchaseFlow } from "@/lib/purchase";
import MarkdownViewer from "../markdown-viewer";

type ListingData = ReadContractReturnType<typeof FHEListingsGate.abi, "getListing">;

interface Props {
  listing: ListingData;
  listingIdx: bigint;
}

function trimEth(eth: string): string {
  if (!eth.includes(".")) return eth;
  let out = eth.replace(/0+$/, "");
  if (out.endsWith(".")) out += "0";
  return out;
}

/** Render the decrypted plaintext: markdown when it decodes as UTF-8, otherwise
 *  a binary notice — and always a download. Object URL is revoked on unmount. */
function PurchasedContent({ content, listingIdx }: { content: Uint8Array; listingIdx: bigint }) {
  const text = useMemo(() => {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(content);
    } catch {
      return null;
    }
  }, [content]);

  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const objectUrl = URL.createObjectURL(
      new Blob([content as unknown as BlobPart], { type: "application/octet-stream" })
    );
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [content]);

  const filename = `purchased-listing-${listingIdx}.${text !== null ? "md" : "bin"}`;

  return (
    <div class="flex flex-col gap-2">
      <div class="alert alert-success text-sm">
        <span>Decrypted ✓ — this is the private content you purchased.</span>
      </div>
      {text !== null ? (
        <div class="border border-base-300 rounded-box p-3">
          <MarkdownViewer markdown={text} safe />
        </div>
      ) : (
        <div class="alert alert-info text-sm">
          <span>Binary content — use the download button to save it.</span>
        </div>
      )}
      {url && (
        <a class="btn btn-primary btn-lg no-underline self-start" href={url} download={filename}>
          Download
        </a>
      )}
    </div>
  );
}

export default function BuyPanel({ listing, listingIdx }: Props) {
  const flow = usePurchaseFlow({ listing, listingIdx });
  const { phase } = flow;
  const [rating, setRating] = useState<number | null>(null);

  const priceWei = costWeiFor(listing.priceCentsUSD);
  const isFree = listing.priceCentsUSD === 0n;
  const priceLabel = isFree ? "free" : `${trimEth(formatEther(priceWei))} ETH`;
  const isActive = Number(listing.status) === 0;

  function renderAction() {
    switch (phase.kind) {
      case "idle":
        if (!isActive) {
          return (
            <div class="alert alert-info text-sm">
              <span>This listing is no longer available.</span>
            </div>
          );
        }
        return (
          <div class="flex flex-wrap items-center gap-3">
            <button class="btn btn-primary" disabled={!flow.ready} onClick={flow.buy}>
              {isFree ? "Buy (free)" : `Buy for ${priceLabel}`}
            </button>
            <span class="text-sm text-base-content/60">
              One wallet prompt. You pay exactly {priceLabel}.
            </span>
          </div>
        );
      case "buying":
        return (
          <button class="btn btn-primary" disabled>
            <span class="loading loading-spinner loading-xs" /> Buying…
          </button>
        );
      case "awaitingFinality":
        return (
          <div class="flex flex-col gap-2">
            <div class="alert alert-info text-sm">
              <span>Purchased ✓ — access unlocks after the finality window.</span>
            </div>
            <div class="inline-flex items-center gap-2 text-sm text-base-content/70">
              <span class="loading loading-spinner loading-xs" />
              Unlocks in {flow.blocksRemaining?.toString() ?? "…"} block
              {flow.blocksRemaining === 1n ? "" : "s"}…
            </div>
          </div>
        );
      case "readyToGrant":
        return (
          <div class="flex flex-col gap-2">
            <div class="alert alert-success text-sm">
              <span>Purchased ✓ — finality reached.</span>
            </div>
            <button
              class="btn btn-primary self-start"
              disabled={!flow.ready}
              onClick={flow.grantAccess}
            >
              Unlock access
            </button>
          </div>
        );
      case "granting":
        return (
          <button class="btn btn-primary self-start" disabled>
            <span class="loading loading-spinner loading-xs" /> Unlocking…
          </button>
        );
      case "readyToReceive":
        return (
          <div class="flex flex-col gap-2">
            <div class="alert alert-success text-sm">
              <span>Purchased ✓ — decrypt to view your content (one signature).</span>
            </div>
            <button
              class="btn btn-primary self-start"
              disabled={!flow.ready}
              onClick={flow.receive}
            >
              Receive content
            </button>
          </div>
        );
      case "receiving":
        return (
          <button class="btn btn-primary self-start" disabled>
            <span class="loading loading-spinner loading-xs" /> {receivePhaseLabel(phase.sub)}
          </button>
        );
      case "received":
        return (
          <div class="flex flex-col gap-3">
            <PurchasedContent content={phase.content} listingIdx={listingIdx} />
            <div class="flex flex-col gap-2 border-t border-base-300 pt-3">
              <span class="text-sm font-medium">
                Approve delivery to release payment to the seller
              </span>
              <div class="flex flex-wrap items-center gap-2">
                <select
                  class="select select-bordered select-sm"
                  data-testid="rating-select"
                  value={rating ?? ""}
                  onChange={(e) => setRating(Number((e.target as HTMLSelectElement).value))}
                >
                  <option value="" disabled>
                    Rate 0–10…
                  </option>
                  {Array.from({ length: 11 }, (_, i) => (
                    <option value={i}>{i}</option>
                  ))}
                </select>
                <button
                  class="btn btn-primary btn-sm"
                  disabled={!flow.ready || rating === null}
                  onClick={() => rating !== null && flow.approve(rating)}
                >
                  Approve &amp; release
                </button>
              </div>
            </div>
          </div>
        );
      case "settling":
        return (
          <div class="flex flex-col gap-3">
            <PurchasedContent content={phase.content} listingIdx={listingIdx} />
            <button class="btn btn-primary btn-sm self-start" disabled>
              <span class="loading loading-spinner loading-xs" /> Approving…
            </button>
          </div>
        );
      case "settled":
        return (
          <div class="flex flex-col gap-3">
            <div class="alert alert-success text-sm">
              <span>
                Completed ✓ — thanks for your purchase
                {phase.rating !== null ? ` (rated ${phase.rating}/10)` : ""}.
              </span>
            </div>
            {phase.content !== null ? (
              <PurchasedContent content={phase.content} listingIdx={listingIdx} />
            ) : (
              <button
                class="btn btn-outline btn-sm self-start"
                disabled={!flow.ready}
                onClick={flow.receive}
              >
                Re-decrypt content
              </button>
            )}
          </div>
        );
      case "activeEscrow":
        return (
          <div class="alert alert-info text-sm">
            <span>
              You have an active escrow for this listing (status: {escrowStatusLabel(phase.status)}
              ). Manage it from the{" "}
              <Link href="/account/purchased" class="link">
                Purchased tab in your account
              </Link>
              .
            </span>
          </div>
        );
      case "error":
        return (
          <div class="flex flex-col gap-2">
            <div class="alert alert-error text-sm">
              <span>{phase.message}</span>
            </div>
            <button class="btn btn-outline btn-sm self-start" onClick={flow.retry}>
              Try again
            </button>
          </div>
        );
      default:
        return null;
    }
  }

  return (
    <section class="flex flex-col gap-3 p-4 border border-base-content/25 rounded-box">
      <h5>Purchase</h5>
      {flow.restoring && (
        <div class="inline-flex items-center gap-2 text-sm text-base-content/60">
          <span class="loading loading-spinner loading-xs" /> Checking your purchases…
        </div>
      )}
      {!flow.ready && flow.notReadyReason && (
        <div class="alert alert-warning text-sm">
          <span>{flow.notReadyReason}</span>
        </div>
      )}
      {renderAction()}
    </section>
  );
}
