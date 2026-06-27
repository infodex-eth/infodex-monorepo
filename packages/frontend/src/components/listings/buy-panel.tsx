// Buyer purchase panel (B1) — lives on the listing-detail page, right under the
// price. Thin presentation over `usePurchaseFlow`: it renders the CTA for the
// current phase, the finality countdown, the decrypt + content viewer, the
// rating + approve controls, and the Sepolia capability gate. All business logic
// is in `lib/purchase/`.

import { useEffect, useMemo, useState } from "preact/hooks";
import { Link } from "wouter-preact";
import { formatEther, parseEther, type ReadContractReturnType } from "viem";

import { FHEListingsGate } from "@/contracts";
import {
  costWeiFor,
  escrowStatusLabel,
  receivePhaseLabel,
  sniffContentType,
  usePurchaseFlow,
} from "@/lib/purchase";
import type { CoverageInfo, ListingRating, RecoveredFile } from "@/lib/purchase";
import { SecurityLimitations } from "@/components/disclosure/security-limitations";
import { fmtEth, trimEth } from "@/lib/fmt";
import { BusyButton, Card, Tooltip } from "@/components/ui";
import MarkdownViewer from "../markdown-viewer";
import { BuyerDisputeStatus } from "../court/buyer-dispute-status";
import { RaiseDisputeButton } from "../court/raise-dispute-button";
import { RatingBadge } from "./rating-badge";

type ListingData = ReadContractReturnType<typeof FHEListingsGate.abi, "getListing">;

interface Props {
  listing: ListingData;
  listingIdx: bigint;
  /** Average-rating aggregate (`getListingRating`), fed from the detail page's
   *  multicall. Shown in the panel header so the buyer sees the aggregate before
   *  casting their own rating. `undefined` while the read is in flight. */
  listingRating?: ListingRating;
}

/** Parse an ETH-decimal string to wei, or null if blank/malformed. */
function tryParseEthWei(s: string): bigint | null {
  const t = s.trim();
  if (t.length === 0) return null;
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  try {
    return parseEther(t as `${number}`);
  } catch {
    return null;
  }
}

/** Reserved/free seller-stake split + the optional dedicated-coverage floor
 *  (M-COVER, §2.1). The split is read-only and shows wherever the gate is
 *  deployed; the floor control is the new write UI, rendered only when buying
 *  is possible (`ready`, Sepolia-gated upstream). Default = shared coverage
 *  (floor 0), byte-identical to the pre-M-COVER buy. */
function CoverageSection({
  coverage,
  ready,
  dedicated,
  setDedicated,
  floorEth,
  setFloorEth,
  floorWei,
}: {
  coverage: CoverageInfo | null;
  ready: boolean;
  dedicated: boolean;
  setDedicated: (v: boolean) => void;
  floorEth: string;
  setFloorEth: (v: string) => void;
  floorWei: bigint | null;
}) {
  if (!coverage) return null;
  const overGrantable = floorWei !== null && floorWei > coverage.grantableWei;
  return (
    <div class="flex flex-col gap-2 rounded-box border border-light p-3 text-sm">
      <div class="flex flex-wrap gap-x-4 gap-y-1">
        <span>
          Coverage free now:{" "}
          <span class="font-medium" data-testid="coverage-free">
            {fmtEth(coverage.freeStakeWei)}
          </span>
        </span>
        <span class="text-base-content/60">reserved: {fmtEth(coverage.reservedStakeWei)}</span>
      </div>
      <p class="text-base-content/60">
        Seller stake backs disputes. By default your copy draws on the shared pool. You can instead
        reserve dedicated coverage so a later buyer's dispute can't drain what backs you.
      </p>
      {ready && (
        <label class="flex items-center gap-2">
          <input
            type="checkbox"
            class="checkbox checkbox-sm"
            data-testid="coverage-dedicated-toggle"
            checked={dedicated}
            onChange={(e) => setDedicated((e.target as HTMLInputElement).checked)}
          />
          <span class="inline-flex items-center gap-1">
            Reserve dedicated coverage for my copy
            <Tooltip tip="Reserves part of the seller's stake exclusively for your copy, up to the floor you set, so a later buyer's dispute can't drain the coverage backing you. You still pay only the listing price." />
          </span>
        </label>
      )}
      {ready && dedicated && (
        <div class="flex flex-col gap-1">
          <label class="input input-bordered input-sm flex items-center gap-2">
            <input
              type="text"
              inputmode="decimal"
              class="grow"
              data-testid="coverage-floor-input"
              placeholder={trimEth(formatEther(coverage.grantableWei))}
              value={floorEth}
              onInput={(e) => setFloorEth((e.target as HTMLInputElement).value)}
            />
            <span class="text-base-content/60">ETH</span>
            <button
              type="button"
              class="btn btn-sm btn-ghost"
              onClick={() => setFloorEth(trimEth(formatEther(coverage.grantableWei)))}
            >
              Max
            </button>
          </label>
          <span class={`text-sm ${overGrantable ? "text-warning" : "text-base-content/60"}`}>
            {overGrantable
              ? `Above the ${fmtEth(coverage.grantableWei)} free right now — the buy will revert unless coverage frees up.`
              : `Up to ${fmtEth(coverage.grantableWei)} can be reserved for your copy. You still pay only the listing price.`}
          </span>
        </div>
      )}
    </div>
  );
}

/** Render the decrypted plaintext: markdown when it decodes as UTF-8, otherwise
 *  a binary notice — and always a download with the RIGHT name + extension.
 *  New listings carry the real name/MIME in the plaintext header (M25.1); legacy
 *  (headerless) listings sniff magic bytes, falling back to `.md` for text /
 *  `.bin` for binary. Object URL is revoked on unmount. */
function PurchasedContent({ content, listingIdx }: { content: RecoveredFile; listingIdx: bigint }) {
  const bytes = content.bytes;
  const text = useMemo(() => {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }, [bytes]);

  const { downloadName, blobType } = useMemo(() => {
    if (content.fileName) {
      return {
        downloadName: content.fileName,
        blobType:
          content.contentType || sniffContentType(bytes)?.contentType || "application/octet-stream",
      };
    }
    const sniff = sniffContentType(bytes);
    if (sniff) {
      return {
        downloadName: `purchased-listing-${listingIdx}.${sniff.ext}`,
        blobType: sniff.contentType,
      };
    }
    return text !== null
      ? { downloadName: `purchased-listing-${listingIdx}.md`, blobType: "text/markdown" }
      : {
          downloadName: `purchased-listing-${listingIdx}.bin`,
          blobType: "application/octet-stream",
        };
  }, [content.fileName, content.contentType, bytes, text, listingIdx]);

  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const objectUrl = URL.createObjectURL(
      new Blob([bytes as unknown as BlobPart], { type: blobType })
    );
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [bytes, blobType]);

  return (
    <div class="flex flex-col gap-2">
      <div class="alert alert-success text-sm">
        <span>Decrypted ✓ — this is the private content you purchased.</span>
      </div>
      {text !== null ? (
        <div class="border border-light rounded-box p-3">
          <MarkdownViewer markdown={text} safe />
        </div>
      ) : (
        <div class="alert alert-info text-sm">
          <span>
            Binary content (<span class="font-mono">{downloadName}</span>) — use the download button
            to save it.
          </span>
        </div>
      )}
      {url && (
        <a
          class="btn btn-primary btn-lg no-underline self-start"
          href={url}
          download={downloadName}
        >
          Download
        </a>
      )}
    </div>
  );
}

export default function BuyPanel({ listing, listingIdx, listingRating }: Props) {
  const flow = usePurchaseFlow({ listing, listingIdx });
  const { phase, weiPerCent, coverage } = flow;
  const [rating, setRating] = useState<number | null>(null);

  // Coverage floor (M-COVER, §2.1): default = shared coverage (floor 0). When
  // the buyer opts into dedicated coverage, the floor is the parsed ETH input.
  const [dedicated, setDedicated] = useState(false);
  const [floorEth, setFloorEth] = useState("");
  const floorWei = useMemo(
    () => (dedicated ? tryParseEthWei(floorEth) : 0n),
    [dedicated, floorEth]
  );

  const isFree = listing.priceCentsUSD === 0n;
  // Quote from the LIVE price (`flow.weiPerCent`). Null while the read is in
  // flight / failed — the Buy CTA stays disabled so we never forward a
  // stale-priced `value` the contract would reject as `InsufficientFunds`.
  const priceWei = isFree
    ? 0n
    : weiPerCent !== null
      ? costWeiFor(listing.priceCentsUSD, weiPerCent)
      : null;
  const priceReady = priceWei !== null;
  const priceLabel = isFree ? "free" : priceWei !== null ? fmtEth(priceWei) : "…";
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
          <div class="flex flex-col gap-3">
            <CoverageSection
              coverage={coverage}
              ready={flow.ready}
              dedicated={dedicated}
              setDedicated={setDedicated}
              floorEth={floorEth}
              setFloorEth={setFloorEth}
              floorWei={floorWei}
            />
            <div class="flex flex-wrap items-center gap-3">
              <button
                class="btn btn-primary"
                disabled={!flow.ready || !priceReady || floorWei === null}
                onClick={() => flow.buy(floorWei ?? 0n)}
              >
                {isFree ? "Buy (free)" : `Buy for ${priceLabel}`}
              </button>
              <span class="text-sm text-base-content/60">
                One wallet prompt. You pay exactly {priceLabel}.
              </span>
            </div>
          </div>
        );
      case "buying":
        return (
          <BusyButton busy class="btn-primary">
            Buying…
          </BusyButton>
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
          <BusyButton busy class="btn-primary self-start">
            Unlocking…
          </BusyButton>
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
          <BusyButton busy class="btn-primary self-start">
            {receivePhaseLabel(phase.sub)}
          </BusyButton>
        );
      case "received":
        return (
          <div class="flex flex-col gap-3">
            <PurchasedContent content={phase.content} listingIdx={listingIdx} />
            <div class="flex flex-col gap-2 border-t border-light pt-3">
              <span class="text-sm font-medium inline-flex items-center gap-1">
                Approve delivery to release payment to the seller
                <Tooltip tip="Your 0–10 rating of this purchase. It's recorded on-chain when you approve and feeds into the seller's public average rating." />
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
            {/* Item 1 — dispute the delivery instead of approving. Same decision
                window + machinery as the Purchased tab; hidden off-Sepolia and
                once the raise window lapses (gated on `availableAction`). */}
            <RaiseDisputeButton
              escrowId={phase.escrowId}
              snapshotCourtCostWei={listing.snapshotCourtCostWei}
              snapshotDeterrenceWei={listing.snapshotDeterrenceWei}
            />
          </div>
        );
      case "settling":
        return (
          <div class="flex flex-col gap-3">
            <PurchasedContent content={phase.content} listingIdx={listingIdx} />
            <BusyButton busy class="btn-primary btn-sm self-start">
              Approving…
            </BusyButton>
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
                class="btn btn-neutral btn-sm self-start"
                disabled={!flow.ready}
                onClick={flow.receive}
              >
                Re-decrypt content
              </button>
            )}
          </div>
        );
      case "activeEscrow":
        // The buyer holds an escrow that's in (or past) a dispute. Show its live
        // court state / terminal outcome inline (D6) — augmenting, not replacing,
        // the deep link to the Purchased tab where the dispute ACTIONS live.
        return (
          <div class="flex flex-col gap-2">
            <div class="alert alert-info text-sm">
              <span>
                You have an active escrow for this listing (status:{" "}
                {escrowStatusLabel(phase.status)}). Manage it from the{" "}
                <Link href="/account/purchased" class="link">
                  Purchased tab in your account
                </Link>
                .
              </span>
            </div>
            <BuyerDisputeStatus escrowId={phase.escrowId} status={phase.status} />
          </div>
        );
      case "error":
        return (
          <div class="flex flex-col gap-2">
            <div class="alert alert-error text-sm">
              <span>{phase.message}</span>
            </div>
            <button class="btn btn-neutral btn-sm self-start" onClick={flow.retry}>
              Try again
            </button>
          </div>
        );
      default:
        return null;
    }
  }

  return (
    <Card tag="section" class="flex flex-col gap-3 p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h5 class="m-0">Purchase</h5>
        <RatingBadge rating={listingRating} class="text-sm" />
      </div>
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
      {flow.escrowReservedCoverageWei !== null && (
        <p class="text-sm text-base-content/60" data-testid="escrow-coverage">
          {flow.escrowReservedCoverageWei > 0n
            ? `Your copy is backed by ${fmtEth(flow.escrowReservedCoverageWei)} of dedicated seller coverage.`
            : "Your copy draws on this listing's shared coverage pool."}
        </p>
      )}
      <SecurityLimitations />
    </Card>
  );
}
