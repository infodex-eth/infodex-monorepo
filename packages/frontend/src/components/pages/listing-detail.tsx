import { useEffect, useState } from "preact/hooks";
import { Link } from "wouter-preact";
import {
  formatEther,
  hexToString,
  type ReadContractReturnType,
} from "viem";
import { FHEListingsGate } from "@/contracts";
import { useViem } from "../providers/viem-provider";
import MarkdownViewer from "../markdown-viewer";
import type { MetaEvidence } from "@/lib/publish/erc1497";
import { arweaveUrl, fetchMetaEvidence, fetchPublicMd } from "@/lib/arweave/fetch";

type Listing = ReadContractReturnType<typeof FHEListingsGate.abi, "getListing">;

interface Props {
  params: { listingIdx: string };
}

const STATUS_LABEL: Record<number, string> = {
  0: "Active",
  1: "Sold",
  2: "Delisted",
};

const RELEASE_STRATEGY_LABEL: Record<number, string> = {
  0: "Soft finality",
  1: "Safe finality",
  2: "Hard finality",
};

const COPIES_LABEL: Record<number, string> = {
  0: "Single copy",
  1: "Limited copies",
  2: "Unlimited copies",
};

function trimEth(eth: string): string {
  if (!eth.includes(".")) return eth;
  let out = eth.replace(/0+$/, "");
  if (out.endsWith(".")) out += "0";
  return out;
}

function formatPriceUSD(priceCentsUSD: bigint): string {
  if (priceCentsUSD === 0n) return "Free";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(Number(priceCentsUSD) / 100);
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

  const listingIdx = parseListingIdx(params.listingIdx);

  const [listing, setListing] = useState<Listing | null>(null);
  const [trustValueBps, setTrustValueBps] = useState<number | null>(null);
  const [chainState, setChainState] = useState<"loading" | "ok" | "not-found">("loading");

  const [metaEvidence, setMetaEvidence] = useState<MetaEvidence | null>(null);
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
        const [listingRes, trustRes] = await client.multicall({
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

  useEffect(() => {
    if (!listing) return;
    let cancelled = false;
    async function readOffchain() {
      try {
        const [me, md] = await Promise.all([
          fetchMetaEvidence(listing!.manifestId),
          fetchPublicMd(listing!.manifestId),
        ]);
        if (cancelled) return;
        setMetaEvidence(me);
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

  // SR1 §3.1.5 — multi-copy over-commit warning (lifted from listing-card.tsx).
  const liveCommitWei =
    BigInt(listing.liveEscrowCount) *
    (listing.snapshotCourtCostWei + listing.snapshotDeterrenceWei);
  const isMultiCopy = listing.copies !== 0;
  const overCommitted = isMultiCopy && liveCommitWei > listing.stakedWei;

  const description = metaEvidence?.description ?? decodedTitle;
  const manifestGatewayUrl = arweaveUrl(listing.manifestId);

  return (
    <div class="flex flex-col gap-6">
      <header class="flex flex-col gap-2">
        <h1 class="m-0 text-3xl font-bold leading-tight">{decodedTitle}</h1>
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
          <span class="badge badge-ghost badge-sm">Status: {STATUS_LABEL[listing.status] ?? listing.status}</span>
          <span class="badge badge-ghost badge-sm">
            {RELEASE_STRATEGY_LABEL[listing.releaseStrategy] ?? listing.releaseStrategy}
          </span>
          <span class="badge badge-ghost badge-sm">
            {COPIES_LABEL[listing.copies] ?? listing.copies}
          </span>
        </div>
      </header>

      <section class="flex flex-wrap items-center gap-4 p-4 border border-base-300 rounded-box">
        <div class="text-3xl font-bold text-success">{formattedPrice}</div>
        <div class="text-sm text-base-content/70">
          {listing.numCopies.toString()} {listing.copies === 0 ? "copy" : "copies"} available
        </div>
        <div class="text-sm text-base-content/70">
          {listing.liveEscrowCount.toString()} active escrow
          {listing.liveEscrowCount === 1 ? "" : "s"}
        </div>
      </section>

      <section
        class="flex flex-col gap-2 p-4 border border-base-300 rounded-box"
        title={`Stake ${stakeEth} ETH covers court ${courtEth} + deterrence ${deterrenceEth}`}
      >
        <div class="flex items-center gap-2">
          <span class="font-semibold">Trust</span>
          {trustPct === null ? (
            <span class="loading loading-dots loading-xs" aria-label="loading trust value" />
          ) : (
            <span class="text-xl font-bold">{trustPct}%</span>
          )}
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 text-sm">
          <div>
            <div class="text-base-content/60">Staked</div>
            <div class="font-mono">{stakeEth} ETH</div>
          </div>
          <div>
            <div class="text-base-content/60">Court cost (snapshot)</div>
            <div class="font-mono">{courtEth} ETH</div>
          </div>
          <div>
            <div class="text-base-content/60">Deterrence (snapshot)</div>
            <div class="font-mono">{deterrenceEth} ETH</div>
          </div>
        </div>
        {overCommitted && (
          <div class="alert alert-warning text-xs">
            <span>
              Stake is over-committed across {listing.liveEscrowCount.toString()} outstanding buyers
              — a later dispute may slash less than the headline trust value suggests.
            </span>
          </div>
        )}
      </section>

      <section class="flex flex-col gap-2">
        <h2 class="m-0 text-xl font-semibold">Description</h2>
        <p class="m-0 text-base-content/80">{description}</p>
      </section>

      <section class="flex flex-col gap-2">
        <h2 class="m-0 text-xl font-semibold">Public preview</h2>
        {offchainState === "loading" && (
          <div class="loading loading-spinner" aria-label="loading public content" />
        )}
        {offchainState === "error" && (
          <div class="alert alert-info text-sm">
            <span>
              Couldn't load the off-chain bundle from Arweave. The on-chain commitment
              (<code class="font-mono">{listing.manifestId}</code>) is recorded but the content
              may not be uploaded yet, or the gateway is unreachable.
            </span>
          </div>
        )}
        {offchainState === "ok" && publicMd !== null && <MarkdownViewer markdown={publicMd} />}
      </section>

      <footer class="text-xs text-base-content/60">
        Manifest:{" "}
        <a
          href={manifestGatewayUrl}
          target="_blank"
          rel="noreferrer"
          class="font-mono hover:text-primary"
        >
          {listing.manifestId}
        </a>
      </footer>
    </div>
  );
}
