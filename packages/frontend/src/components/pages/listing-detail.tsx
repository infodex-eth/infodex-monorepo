import { useEffect, useState } from "preact/hooks";
import { Link } from "wouter-preact";
import { formatEther, hexToString, type ReadContractReturnType } from "viem";
import { FHEListingsGate } from "@/contracts";
import type { ListingRating } from "@/lib/purchase";
import { useViem } from "../providers/viem-provider";
import { useChain } from "../providers/chain-provider";
import MarkdownViewer from "../markdown-viewer";
import BuyPanel from "../listings/buy-panel";
import { RatingBadge } from "../listings/rating-badge";
import { arweaveUrl, fetchMetaEvidence, fetchPublicMd } from "@/lib/arweave/fetch";
import { featuresFor, rpcUrlsFor } from "@/lib/chain-config";
import {
  availabilityLabel,
  copiesLabel,
  listingStatusLabel,
  releaseStrategyLabel,
} from "@/lib/listings/labels";
import { fmtEth, formatPriceUSD, trimEth } from "@/lib/fmt";
import { warmFheInstance } from "@/lib/publish";
import { Card, OverCommitWarning, Tooltip } from "@/components/ui";

type Listing = ReadContractReturnType<typeof FHEListingsGate.abi, "getListing">;

interface Props {
  params: { listingIdx: string };
}

function parseListingIdx(raw: string): bigint | null {
  try {
    const n = BigInt(raw);
    if (n < 0n) return null;
    return n;
  } catch {
    return null;
  }
}

export default function ListingDetailPage({ params }: Props) {
  const client = useViem();
  const { chain } = useChain();

  const listingIdx = parseListingIdx(params.listingIdx);

  // Warm the heavy Zama FHE relayer SDK (WASM compile + multi-MB public-key fetch
  // + relayer round-trip) the moment the page opens — not when the user clicks
  // Buy/Receive. This page hosts `BuyPanel`, whose `receive()` builds the
  // userDecrypt EIP-712 envelope INSIDE the cold worker instance BEFORE the
  // wallet signature popup, so a cold tab otherwise pays 10–20s of FHE init in
  // the same gesture as the popup (M25.3). Chain-gated so we never trip the
  // Sepolia-only FHE guard; fire-and-forget — the real receive path still
  // surfaces failures, and the warmed worker instance is reused (memoized per
  // chainId). Mirrors `publish.tsx`'s warm.
  useEffect(() => {
    const f = featuresFor(chain.id);
    if (!f.fheWritesEnabled) return;
    const network = rpcUrlsFor(chain.id)[0];
    if (network) void warmFheInstance({ network, chainId: chain.id }).catch(() => {});
  }, [chain.id]);

  const [listing, setListing] = useState<Listing | null>(null);
  const [trustValueBps, setTrustValueBps] = useState<number | null>(null);
  // Honest-trust breakdown reads (M-REP, §2.2). `reservedStakeWei` rides the
  // initial multicall (idx known up front); `publisherLockedStakeWei` is a
  // dependent follow-up read (publisher known only after `getListing`).
  const [reservedStakeWei, setReservedStakeWei] = useState<bigint | null>(null);
  const [publisherLockedStakeWei, setPublisherLockedStakeWei] = useState<bigint | null>(null);
  // Average-rating aggregate (`getListingRating`). The idx is known up front, so
  // it rides the initial multicall (unlike `publisherLockedStakeWei`).
  const [listingRating, setListingRating] = useState<ListingRating | null>(null);
  const [chainState, setChainState] = useState<"loading" | "ok" | "not-found">("loading");

  const [publicMd, setPublicMd] = useState<string | null>(null);
  const [offchainState, setOffchainState] = useState<"loading" | "ok" | "error">("loading");

  useEffect(() => {
    if (listingIdx === null) {
      setChainState("not-found");
      return;
    }

    let cancelled = false;
    async function readChain() {
      try {
        const [listingRes, trustRes, reservedRes, ratingRes] = await client.multicall({
          contracts: [
            {
              address: FHEListingsGate.address,
              abi: FHEListingsGate.abi,
              functionName: "getListing" as const,
              args: [listingIdx!],
            },
            {
              address: FHEListingsGate.address,
              abi: FHEListingsGate.abi,
              functionName: "getTrustValue" as const,
              args: [listingIdx!],
            },
            {
              address: FHEListingsGate.address,
              abi: FHEListingsGate.abi,
              functionName: "reservedStakeWei" as const,
              args: [listingIdx!],
            },
            {
              address: FHEListingsGate.address,
              abi: FHEListingsGate.abi,
              functionName: "getListingRating" as const,
              args: [listingIdx!],
            },
          ],
        });
        if (cancelled) return;
        if (listingRes.status !== "success") {
          setChainState("not-found");
          return;
        }
        const l = listingRes.result as Listing;
        if (!l.exists) {
          setChainState("not-found");
          return;
        }
        setListing(l);
        if (trustRes.status === "success") {
          setTrustValueBps(Number(trustRes.result as bigint));
        }
        if (reservedRes.status === "success") {
          setReservedStakeWei(reservedRes.result as bigint);
        }
        if (ratingRes.status === "success") {
          const [sum, count] = ratingRes.result as readonly [bigint, bigint];
          setListingRating({ sum, count });
        }
        setChainState("ok");
      } catch (err) {
        console.error("listing read failed:", err);
        if (!cancelled) setChainState("not-found");
      }
    }
    readChain();
    return () => {
      cancelled = true;
    };
  }, [client, params.listingIdx]);

  // Dependent follow-up read (M-REP, §2.2): the reputation cap aggregate is keyed
  // by publisher, which `getListing` resolves, so it can't ride the initial
  // multicall. Bounded + informational — a failure just hides the cap line.
  useEffect(() => {
    if (!listing) return;
    const publisher = listing.publisher;
    let cancelled = false;
    (async () => {
      try {
        const locked = await client.readContract({
          address: FHEListingsGate.address,
          abi: FHEListingsGate.abi,
          functionName: "publisherLockedStakeWei",
          args: [publisher],
        });
        if (!cancelled) setPublisherLockedStakeWei(locked as bigint);
      } catch (err) {
        if (!cancelled) console.warn("publisherLockedStakeWei read failed:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, listing]);

  useEffect(() => {
    if (!listing) return;
    let cancelled = false;
    async function readOffchain() {
      try {
        const [, md] = await Promise.all([
          fetchMetaEvidence(listing!.manifestId),
          fetchPublicMd(listing!.manifestId),
        ]);
        if (cancelled) return;
        setPublicMd(md);
        setOffchainState("ok");
      } catch (err) {
        console.error("arweave fetch failed:", err);
        if (!cancelled) setOffchainState("error");
      }
    }
    readOffchain();
    return () => {
      cancelled = true;
    };
  }, [listing]);

  if (chainState === "loading") {
    return <div className="loading loading-spinner"></div>;
  }

  if (chainState === "not-found" || !listing) {
    return (
      <div class="prose">
        <h1>Listing not found</h1>
        <p>
          No listing exists at index <code>{params.listingIdx}</code>.
        </p>
        <p>
          <Link href="/listings">Back to listings</Link>
        </p>
      </div>
    );
  }

  const decodedTitle = hexToString(listing.title).replace(/\0/g, "") || "Untitled Listing";
  const shortPublisher = `${listing.publisher.slice(0, 6)}...${listing.publisher.slice(-4)}`;
  const datePosted = new Date(Number(listing.blockTimestampWhenPosted) * 1000).toLocaleDateString(
    undefined,
    { year: "numeric", month: "short", day: "numeric" }
  );
  const formattedPrice = formatPriceUSD(listing.priceCentsUSD);
  const stakeEth = trimEth(formatEther(listing.stakedWei));
  const courtEth = trimEth(formatEther(listing.snapshotCourtCostWei));
  const deterrenceEth = trimEth(formatEther(listing.snapshotDeterrenceWei));
  const trustPct = trustValueBps === null ? null : (trustValueBps / 100).toFixed(1);

  // Honest-trust breakdown (M-REP, §2.2). `getTrustValue` (the bps above) is the
  // on-chain source of truth — never recomputed here. `freeStake = stakedWei −
  // reservedStakeWei` is the only client-side derivation (no on-chain getter).
  const freeStakeWei =
    reservedStakeWei !== null && listing.stakedWei > reservedStakeWei
      ? listing.stakedWei - reservedStakeWei
      : 0n;
  const noLockedStake = publisherLockedStakeWei === 0n;

  // SR1 §3.1.5 — multi-copy over-commit warning (lifted from listing-card.tsx).
  const liveCommitWei =
    BigInt(listing.liveEscrowCount) *
    (listing.snapshotCourtCostWei + listing.snapshotDeterrenceWei);
  const isMultiCopy = listing.copies !== 0;
  const overCommitted = isMultiCopy && liveCommitWei > listing.stakedWei;

  const manifestGatewayUrl = arweaveUrl(listing.manifestId);

  return (
    <div class="flex flex-col gap-6">
      <header class="flex flex-col gap-2">
        <h3>{decodedTitle}</h3>
        <div class="flex flex-wrap items-center gap-2 text-sm text-base-content/70">
          <span>by</span>
          <Link
            href={`/user/${listing.publisher}`}
            class="font-mono hover:text-primary"
            title={listing.publisher}
          >
            {shortPublisher}
          </Link>
          <span>on {datePosted}</span>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <span class="badge badge-info badge-sm">
            Status: {listingStatusLabel(listing.status)}
          </span>
          <span class="badge badge-info badge-sm">
            {releaseStrategyLabel(listing.releaseStrategy)}
          </span>
          <span class="badge badge-info badge-sm">{copiesLabel(listing.copies)}</span>
        </div>
      </header>

      <Card tag="section" class="flex flex-wrap items-center gap-4 p-4">
        <div class="text-3xl font-bold text-success">{formattedPrice}</div>
        <div class="text-sm text-base-content/70">
          {availabilityLabel(listing.copies, listing.numCopies, { withSoldCount: true })}
        </div>
        <div class="text-sm text-base-content/70">
          {listing.liveEscrowCount.toString()} active escrow
          {listing.liveEscrowCount === 1 ? "" : "s"}
        </div>
      </Card>

      <Card
        tag="section"
        class="flex flex-col gap-2 p-4"
        title={`Stake ${stakeEth} ETH covers court ${courtEth} + deterrence ${deterrenceEth}`}
      >
        <div class="flex items-center gap-2">
          <h5>Trust</h5>
          {trustPct === null ? (
            <span class="loading loading-dots loading-xs" aria-label="loading trust value" />
          ) : (
            <span class="text-xl font-bold">{trustPct}%</span>
          )}
        </div>
        {/* Soft, supplementary average-rating signal — distinct from the trust %. */}
        <div class="text-sm">
          <RatingBadge rating={listingRating ?? undefined} />
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 text-sm">
          <div>
            <div class="text-base-content/60">
              <span class="inline-flex items-center gap-1">
                Staked
                <Tooltip tip="The ETH the publisher locks behind this listing. It backs disputes and is slashable if a deal goes wrong — the basis of the trust score." />
              </span>
            </div>
            <div class="font-mono">{stakeEth} ETH</div>
          </div>
          <div>
            <div class="text-base-content/60">
              <span class="inline-flex items-center gap-1">
                Court cost (snapshot)
                <Tooltip tip="Pays the jurors who decide a dispute. Frozen at the value set when the listing was created, so later fee changes don't move it." />
              </span>
            </div>
            <div class="font-mono">{courtEth} ETH</div>
          </div>
          <div>
            <div class="text-base-content/60">
              <span class="inline-flex items-center gap-1">
                Deterrence (snapshot)
                <Tooltip tip="An extra amount the losing side of a dispute forfeits — it discourages frivolous disputes and bad listings. Also frozen at listing time." />
              </span>
            </div>
            <div class="font-mono">{deterrenceEth} ETH</div>
          </div>
        </div>

        {reservedStakeWei !== null && (
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 text-sm">
            <div>
              <div class="text-base-content/60">
                <span class="inline-flex items-center gap-1">
                  Free coverage
                  <Tooltip tip="Unreserved stake still liquid to back a new dispute — total staked minus what's already reserved for live buyers." />
                </span>
              </div>
              <div class="font-mono">{fmtEth(freeStakeWei)}</div>
            </div>
            <div>
              <div class="text-base-content/60">
                <span class="inline-flex items-center gap-1">
                  Reserved for buyers
                  <Tooltip tip="Stake set aside for buyers who reserved dedicated coverage, so one buyer's dispute can't drain another's protection. Not extra money — a slice of the staked total above." />
                </span>
              </div>
              <div class="font-mono">{fmtEth(reservedStakeWei)}</div>
            </div>
            <div>
              <div class="text-base-content/60">
                <span class="inline-flex items-center gap-1">
                  All-listings locked (trust cap)
                  <Tooltip tip="Total slashable stake this publisher locks across ALL their listings — the cap on how much reputation they can display. Not this listing's coverage pool: coverage for THIS listing is the Free coverage / Reserved for buyers cells, and one listing's stake can never cover another listing's dispute." />
                </span>
              </div>
              <div class="font-mono">
                {publisherLockedStakeWei === null ? "…" : fmtEth(publisherLockedStakeWei)}
              </div>
            </div>
          </div>
        )}

        <p class="text-sm text-base-content/60">
          Trust uses <span class="font-medium">free (unreserved) stake</span> plus the publisher's
          reputation, <span class="font-medium">capped at the stake they still lock</span> — you
          can't display reputation you no longer back with slashable capital. Reserved coverage and
          floor-0 deals legitimately lower the liquid number.
        </p>

        {noLockedStake && trustPct !== null && (
          <div class="alert alert-warning text-sm">
            <span>
              This publisher currently locks no slashable stake, so past reputation doesn't count
              toward trust — only currently-backed capital does. A veteran with reputation but no
              locked stake therefore does not show 100%.
            </span>
          </div>
        )}

        {overCommitted && <OverCommitWarning liveEscrowCount={listing.liveEscrowCount} />}
      </Card>

      {listingIdx !== null && (
        <BuyPanel
          listing={listing}
          listingIdx={listingIdx}
          listingRating={listingRating ?? undefined}
        />
      )}

      <section class="flex flex-col gap-2">
        <h2 class="underline decoration-accent">Description</h2>
        {offchainState === "loading" && (
          <div class="loading loading-spinner" aria-label="loading public content" />
        )}
        {offchainState === "error" && (
          <div class="alert alert-info text-sm">
            <span>
              Couldn't load the off-chain bundle from Arweave. The on-chain commitment (
              <code class="inline-block font-mono break-all text-base-content">
                {listing.manifestId}
              </code>
              ) is recorded but
              the content may not be uploaded yet, or the gateway is unreachable.
            </span>
          </div>
        )}
        {offchainState === "ok" && publicMd !== null && <MarkdownViewer markdown={publicMd} safe />}
      </section>

      <hr />

      <footer class="text-sm text-base-content/60">
        Manifest:{" "}
        {/* the 43-char id has no break opportunities — inline-block + break-all
            wraps it as a unit instead of overflowing (same as burner-gate) */}
        <a
          href={manifestGatewayUrl}
          target="_blank"
          rel="noreferrer"
          class="inline-block font-mono break-all hover:text-primary"
        >
          {listing.manifestId}
        </a>
      </footer>
    </div>
  );
}
