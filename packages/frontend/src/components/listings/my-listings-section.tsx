// "Your listings" account-page section (M13.1).
//
// Enumerates the connected publisher's OWN listings via the append-only
// publisher index (`getPublisherProfile(address).listingsIdxs`, resolved by the
// bounded chunked multicall in `usePublisherListings`) — NOT a sentinel
// page-walk over the global feed (M24.3). The index retains Sold/Delisted idxs
// (only `status` flips; `exists` stays true), so sold-out, single-copy-sold,
// and delisted listings all surface here — the publisher can then act on
// disputes raised against them. Each row exposes:
//   - **Top up stake** (inline ETH amount)
//   - **Delist** (gated on `liveEscrowCount === 0`)
//   - **Re-list with different stake** (bundled delist+create as one
//     `BurnerProxy.executeBatch` per spec §3.2.1; no wallet popup unless
//     the burner is short on the new stake)
// plus an under-staked badge re-derived client-side from `isUnderStaked` (the
// on-chain stake gate) rather than sentinel membership (M24.3).
//
// All write paths require `featuresFor(chainId).fheWritesEnabled` AND a
// derived burner. Below those gates the section renders an inline
// explainer (mirroring `BurnerGate`'s copy).
//
// M22.7.4 adds the publisher dispute surface: for each listing with live
// escrows it enumerates the listing's escrows (the bounded `CopyPurchased`
// scan — there is no per-listing escrow getter) and mounts the role-aware
// `DisputeRowActions` for each active dispute, so a publisher can submit
// evidence (wallet-direct) and appeal a BuyerWins majority (burner-routed).

import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  formatEther,
  hexToString,
  parseEther,
  type Address,
  type ReadContractReturnType,
} from "viem";

import { FHEListingsGate, BurnerProxyFactory } from "@/contracts";
import { useBurner, predictProxyAddress } from "@/lib/burner";
import { featuresFor, rpcUrlsFor } from "@/lib/chain-config";
import {
  delistListing,
  relistWithDifferentStake,
  topUpListingStake,
  type StakeOpDeps,
  type StakeOpPhase,
} from "@/lib/listings/manage";
import { usePublisherListings } from "@/lib/listings/use-publisher-listings";
import { isNotAPublisher, isUnderStaked } from "@/lib/listings/publisher";
import { listingStatusLabel } from "@/lib/listings/labels";
import { fetchPrivateEnc, fetchPublicMd, manifestExists } from "@/lib/arweave/fetch";
import {
  decryptPrivate,
  formNumCopiesFromChain,
  markPendingUploadStatus,
  rebuildRecoveryBundle,
  RecoveryManifestMismatchError,
  recoverPrivateFile,
  resumeUpload,
  runPreflight,
  stageRecoveryUpload,
  stripFileHeader,
  suggestedStakeWei,
  userDecrypt,
  warmFheInstance,
  type FheSignTypedDataFn,
  type PublishFormInputs,
  type RecoverPrivatePhase,
  type UploadPhase,
} from "@/lib/publish";
import { useWeiPerCent } from "@/lib/eth-price";
import { errMessage } from "@/lib/fmt";
import { BusyButton, Card, uploadPhaseLabel } from "@/components/ui";
import {
  ESCROW_STATUS,
  findListingEscrows,
  isResolvedDispute,
  type ListingEscrow,
  type ListingRating,
} from "@/lib/purchase";
import { RatingBadge } from "./rating-badge";
import { RegisterPublisherButton } from "./register-publisher-button";
import { useChain } from "../providers/chain-provider";
import { useViem } from "../providers/viem-provider";
import { useWallet } from "../providers/viem-wallet-provider";
import { DisputeRowActions } from "../court/dispute-row-actions";
import { DisputeHistory } from "../court/dispute-history";
import { PrivateFilePicker } from "../publish/private-file-picker";
import { DeriveBurnerButton } from "../wallet/derive-burner-button";
import { FundingSplit } from "../wallet/funding-split";
import { Link } from "wouter-preact";

type GetListingsReturn = ReadContractReturnType<typeof FHEListingsGate.abi, "getListings">;
type ListingData = GetListingsReturn[0][number];
type ListingIdx = GetListingsReturn[1][number];

interface OwnedRow {
  readonly listingIdx: ListingIdx;
  readonly listing: ListingData;
}

/** The `getPublisherProfile` read state. `not-publisher` (the `NotAPublisher`
 *  revert) and a `ready` empty list both render the empty state; a genuine read
 *  failure surfaces as an error alert instead. */
type ProfileRead =
  | { kind: "loading" }
  | { kind: "ready"; idxs: readonly bigint[] }
  | { kind: "not-publisher" }
  | { kind: "error"; message: string };

/** The escrow statuses with a LIVE dispute the publisher can act on (mirrors the
 *  buyer's `disputeActive`). Terminal `DisputeEnded*` are excluded — their
 *  outcome is conveyed by the listing's `liveEscrowCount` (which decrements on
 *  settlement) and live-polling court state for settled escrows doesn't scale. */
const DISPUTE_ACTIVE_STATUSES: ReadonlySet<number> = new Set([
  ESCROW_STATUS.InDispute,
  ESCROW_STATUS.AwaitingRetrial,
  ESCROW_STATUS.AwaitingFinalization,
]);

/** Current UNIX time in seconds, ticking on `intervalMs`. Pure client clock that
 *  drives the per-dispute appeal/finalize window gates + countdown without any
 *  RPC (mirrors `purchased-listings-section.tsx`). Scoped to `ListingDisputes`
 *  so the stake-management rows don't re-render every second. */
function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function MyListingsSection() {
  const { chain } = useChain();
  const publicClient = useViem();
  const { isConnected, address, wallet } = useWallet();
  const { burner } = useBurner();
  const features = featuresFor(chain.id);

  // Enumerate the publisher's own listings off the append-only publisher index
  // (M24.3) — O(yours), not a 50-page sentinel walk over the global feed. A
  // `NotAPublisher` revert (this wallet never published) is classified into the
  // empty state, not a read error.
  const [profile, setProfile] = useState<ProfileRead>({ kind: "loading" });
  const [refreshNonce, setRefreshNonce] = useState(0);

  // D7 raised-dispute signal: each mounted `ListingDisputes` reports its ACTIVE
  // (live) dispute count up here, keyed by listingIdx. The aggregate drives a
  // section-header badge so the publisher sees disputes need attention without
  // scrolling. Keys are stable (append-only index) and values overwrite, so a
  // re-read can only lower a count (a resolved dispute reports 0 before its row
  // unmounts) — no stale-positive. Pure lifted state; no toast/notification infra.
  const [activeByListing, setActiveByListing] = useState<Record<string, number>>({});
  const reportActiveDisputes = useCallback((listingIdx: bigint, count: number) => {
    setActiveByListing((prev) => {
      const key = listingIdx.toString();
      if (prev[key] === count) return prev;
      return { ...prev, [key]: count };
    });
  }, []);
  const totalActiveDisputes = useMemo(
    () => Object.values(activeByListing).reduce((sum, n) => sum + n, 0),
    [activeByListing]
  );

  // Warm the heavy Zama FHE relayer SDK (WASM + multi-MB key fetch + relayer) on
  // mount so the recovery `userDecrypt` signature popup (Re-list / Finish-upload)
  // and the relist `createListing` FHE-encrypt don't pay 10–20s of cold init in
  // the same gesture as the popup (M25.3). Chain-gated; fire-and-forget — the
  // real write paths still surface failures, and the warmed worker instance is
  // reused (memoized per chainId). Mirrors `publish.tsx`'s warm.
  useEffect(() => {
    if (!features.fheWritesEnabled) return;
    const network = rpcUrlsFor(chain.id)[0];
    if (network) void warmFheInstance({ network, chainId: chain.id }).catch(() => {});
  }, [chain.id, features.fheWritesEnabled]);

  useEffect(() => {
    if (!address) {
      setProfile({ kind: "ready", idxs: [] });
      setActiveByListing({});
      return;
    }
    let cancelled = false;
    setProfile({ kind: "loading" });
    // Drop a prior wallet's dispute counts so the badge can't carry across a
    // wallet switch (idxs differ per publisher, so stale keys would linger).
    setActiveByListing({});
    (async () => {
      try {
        const [, , listingsIdxs] = await publicClient.readContract({
          address: FHEListingsGate.address,
          abi: FHEListingsGate.abi,
          functionName: "getPublisherProfile",
          args: [address],
        });
        if (!cancelled) setProfile({ kind: "ready", idxs: listingsIdxs });
      } catch (err) {
        if (cancelled) return;
        if (isNotAPublisher(err)) {
          setProfile({ kind: "not-publisher" });
        } else {
          console.error("MyListingsSection: getPublisherProfile failed", err);
          setProfile({ kind: "error", message: errMessage(err) });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [publicClient, address, refreshNonce]);

  // Resolve the idxs through the bounded chunked multicall (reused from the
  // `/user/:address` gallery — M21 bounded-reads: getters + one bounded
  // multicall, never a getLogs scan). `refreshNonce` forces a re-read after an
  // in-place stake write (top-up/delist) that leaves the append-only idx list —
  // and thus the hook's idx key — unchanged. `exists` stays true through
  // Sold/Delisted, so the hook drops only garbage idxs and those statuses
  // surface (so `ListingDisputes` can mount for them).
  const feed = usePublisherListings(
    profile.kind === "ready" ? profile.idxs : [],
    address ?? null,
    refreshNonce
  );

  const rows = useMemo<readonly OwnedRow[]>(
    () => feed.listings[0].map((listing, i) => ({ listingIdx: feed.listings[1][i], listing })),
    [feed.listings]
  );

  const loading = profile.kind === "loading" || feed.loading;

  const proxyAddr = useMemo<Address | null>(() => {
    if (!burner) return null;
    return predictProxyAddress({
      burnerEOA: burner.address,
      factoryAddress: BurnerProxyFactory.address as Address,
    });
  }, [burner?.address]);

  const writesReady = isConnected && burner !== null && features.fheWritesEnabled;

  if (!isConnected) {
    return (
      <section>
        <h4 class="m-0 mb-2">Your listings</h4>
        <p class="text-sm text-base-content/70 m-0">
          Connect a wallet to manage your published listings.
        </p>
      </section>
    );
  }

  return (
    <section>
      <div class="flex items-center justify-between gap-2 mb-2">
        <div class="flex items-center gap-2">
          <h4 class="m-0">Your listings</h4>
          {totalActiveDisputes > 0 && (
            <span class="badge badge-error badge-sm" data-testid="active-disputes-badge">
              {totalActiveDisputes} active dispute{totalActiveDisputes === 1 ? "" : "s"}
            </span>
          )}
        </div>
        <BusyButton
          busy={loading}
          class="btn-sm btn-secondary"
          onClick={() => setRefreshNonce((n) => n + 1)}
        >
          Refresh
        </BusyButton>
      </div>
      {!features.fheWritesEnabled && (
        <div class="alert alert-warning text-sm mb-2">
          <span>
            FHE writes are disabled on {chain.name}. Switch to Sepolia (Testnet) to top up or delist
            your listings.
          </span>
        </div>
      )}
      {features.fheWritesEnabled && !burner && (
        <div class="flex flex-col space-y-2 mb-2">
          <div class="alert alert-info text-sm">
            <span>Derive a burner from the wallet connect modal to use stake controls.</span>
          </div>

          <DeriveBurnerButton variant="inline" />
        </div>
      )}
      {profile.kind === "error" && (
        <div class="alert alert-error text-sm mb-2">
          <span>Couldn't load your listings from the chain. {profile.message}</span>
        </div>
      )}
      {loading && <p class="text-sm">Loading…</p>}
      {!loading && profile.kind !== "error" && rows.length === 0 && (
        <div class="flex flex-col gap-2">
          <small>You haven't published any listings yet.</small>
          {profile.kind === "not-publisher" && features.fheWritesEnabled && (
            <>
              <small>
                Register as a publisher to set up your profile before your first listing —
                publishing a listing also registers you automatically.
              </small>
              <RegisterPublisherButton onRegistered={() => setRefreshNonce((n) => n + 1)} />
            </>
          )}
        </div>
      )}
      <div class="flex flex-col gap-3">
        {rows.map((row) => (
          <OwnedListingRow
            key={row.listingIdx}
            row={row}
            writesReady={writesReady}
            refreshNonce={refreshNonce}
            onActiveDisputes={reportActiveDisputes}
            getDeps={() =>
              burner && wallet && address && proxyAddr
                ? {
                    burner,
                    walletClient: wallet,
                    walletAddr: address,
                    walletChain: chain,
                    publicClient,
                    chainId: chain.id,
                    proxyAddr,
                  }
                : null
            }
            onActionDone={() => setRefreshNonce((n) => n + 1)}
          />
        ))}
      </div>
    </section>
  );
}

/** One-line status for the burner-batch stake ops (top-up / delist / re-list).
 *  The `provisioning` sub-phases only surface on the first manage op after a
 *  deployment (fresh registry) — register/fund open a wallet popup; the rest
 *  of the flow (including the post-broadcast mining wait) is popup-free. */
function stakePhaseHint(p: StakeOpPhase): string {
  switch (p.kind) {
    case "provisioning":
      switch (p.sub) {
        case "checking":
          return "Checking your burner setup…";
        case "registering":
          return "Registering your burner — confirm in wallet…";
        case "funding":
          return "Funding your burner for gas — confirm in wallet…";
        case "deploying":
          return "Deploying your burner proxy…";
      }
    case "simulating":
      return "Checking the transaction…";
    case "awaitingWallet":
      return "Waiting for wallet confirmation…";
    case "broadcasting":
      return "Confirming on-chain…";
  }
}

interface OwnedListingRowProps {
  readonly row: OwnedRow;
  readonly writesReady: boolean;
  /** Bumped by the section Refresh / a completed stake action — re-scans this
   *  listing's disputes and re-reads each mounted court row in place. */
  readonly refreshNonce: number;
  /** D7: report this listing's live (active) dispute count up to the section so
   *  it can render the aggregate header badge. */
  readonly onActiveDisputes: (listingIdx: bigint, count: number) => void;
  readonly getDeps: () => StakeOpDeps | null;
  readonly onActionDone: () => void;
}

function OwnedListingRow({
  row,
  writesReady,
  refreshNonce,
  onActiveDisputes,
  getDeps,
  onActionDone,
}: OwnedListingRowProps) {
  const { listingIdx, listing } = row;
  const publicClient = useViem();
  const title = hexToString(listing.title).replace(/\0/g, "") || "Untitled";

  // Listing's aggregate buyer rating (D3) — `getListingRating(idx) → (sum,count)`,
  // the honest average over RATED approvals (the on-chain getter; EscrowCompleted
  // has no seller topic, so the publisher card can't scan it). Shown only once at
  // least one rating exists, so the publisher's list stays uncluttered.
  const [listingRating, setListingRating] = useState<ListingRating | undefined>(undefined);

  const [topUpEth, setTopUpEth] = useState("");
  const [topUpError, setTopUpError] = useState<string | undefined>();
  const [pending, setPending] = useState<"top-up" | "delist" | "relist" | "finish-upload" | null>(
    null
  );
  const [actionError, setActionError] = useState<string | undefined>();
  const [phaseHint, setPhaseHint] = useState<string | undefined>();
  const [relistOpen, setRelistOpen] = useState(false);
  const [recoverOpen, setRecoverOpen] = useState(false);
  const [delistConfirmOpen, setDelistConfirmOpen] = useState(false);
  const [uploadUnfinished, setUploadUnfinished] = useState(false);
  const [uploadChecking, setUploadChecking] = useState(true);

  const stakeEth = formatEther(listing.stakedWei);
  const canDelist = listing.liveEscrowCount === 0;
  // Stake mutation (top-up / delist / re-list) only makes sense on an ACTIVE
  // listing (status 0). A Sold (1) or Delisted (2) listing has already had its
  // stake auto-refunded, so those actions are meaningless — and Re-list's
  // post-commit `resumeUpload` would fire a confusing Turbo re-upload (M25.1 D2).
  // The dispute surface + "Finish upload" recovery below stay mounted regardless.
  const isActive = Number(listing.status) === 0;

  // Detect a "bricked" upload: the on-chain Listing.manifestId is always set,
  // but the Arweave bundle is missing when the publisher's device died between
  // commit and the four-item Turbo upload. The manifest uploads last, so a miss
  // here means the bundle is incomplete → offer M15 "Finish upload" recovery.
  useEffect(() => {
    let cancelled = false;
    setUploadChecking(true);
    (async () => {
      const exists = await manifestExists(listing.manifestId);
      if (!cancelled) {
        setUploadUnfinished(!exists);
        setUploadChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [listing.manifestId]);

  // Aggregate buyer rating (D3) — bounded getter; viem coalesces the per-row reads
  // into one multicall. Re-reads after a stake action (a new sale can settle).
  useEffect(() => {
    let cancelled = false;
    publicClient
      .readContract({
        address: FHEListingsGate.address,
        abi: FHEListingsGate.abi,
        functionName: "getListingRating",
        args: [listingIdx],
      })
      .then(([sum, count]) => {
        if (!cancelled) setListingRating({ sum, count });
      })
      .catch(() => {
        if (!cancelled) setListingRating(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [publicClient, listingIdx, refreshNonce]);

  async function readBurnerSituation(deps: StakeOpDeps) {
    const [balance, fees] = await Promise.all([
      deps.publicClient.getBalance({ address: deps.burner.address }),
      deps.publicClient.estimateFeesPerGas(),
    ]);
    const maxFeePerGas = fees.maxFeePerGas;
    if (typeof maxFeePerGas !== "bigint") {
      throw new Error("EIP-1559 fees not available on this chain");
    }
    return { burnerBalanceWei: balance, maxFeePerGas };
  }

  async function onTopUp(e: Event) {
    e.preventDefault();
    setActionError(undefined);
    setTopUpError(undefined);
    const trimmed = topUpEth.trim();
    if (!/^\d+(\.\d+)?$/.test(trimmed)) {
      setTopUpError("Enter a non-negative ETH amount (e.g. 0.01)");
      return;
    }
    let addedStakeWei: bigint;
    try {
      addedStakeWei = parseEther(trimmed as `${number}`);
    } catch {
      setTopUpError("Invalid ETH amount");
      return;
    }
    if (addedStakeWei === 0n) {
      setTopUpError("Amount must be greater than 0");
      return;
    }
    const deps = getDeps();
    if (!deps) {
      setActionError("Wallet/burner not ready");
      return;
    }
    setPending("top-up");
    try {
      const { burnerBalanceWei, maxFeePerGas } = await readBurnerSituation(deps);
      await topUpListingStake(
        {
          listingIdx,
          addedStakeWei,
          burnerBalanceWei,
          maxFeePerGas,
          onPhase: (p) => setPhaseHint(stakePhaseHint(p)),
        },
        deps
      );
      setTopUpEth("");
      onActionDone();
    } catch (err: any) {
      setActionError(errMessage(err));
    } finally {
      setPending(null);
      setPhaseHint(undefined);
    }
  }

  // Open the in-app confirm modal (replaces a blocking window.confirm). The
  // actual delist runs in confirmDelist once the user explicitly confirms.
  function onDelist() {
    setActionError(undefined);
    setDelistConfirmOpen(true);
  }

  async function confirmDelist() {
    setDelistConfirmOpen(false);
    const deps = getDeps();
    if (!deps) {
      setActionError("Wallet/burner not ready");
      return;
    }
    setPending("delist");
    try {
      const { burnerBalanceWei, maxFeePerGas } = await readBurnerSituation(deps);
      // Read the proxy's current balance so the delist batch can sweep the
      // refund — plus anything stranded by an earlier standalone delist — back
      // to the wallet (M-LOCK1). Bounded point-read, no log scan. `stakedWei`
      // is reliable here: delist is gated on `liveEscrowCount === 0`, so no
      // settlement can move it, and the publisher's own top-ups refresh the feed.
      const proxyBalanceWei = await deps.publicClient.getBalance({ address: deps.proxyAddr });
      await delistListing(
        {
          listingIdx,
          stakedWei: listing.stakedWei,
          proxyBalanceWei,
          burnerBalanceWei,
          maxFeePerGas,
          onPhase: (p) => setPhaseHint(stakePhaseHint(p)),
        },
        deps
      );
      onActionDone();
    } catch (err: any) {
      setActionError(errMessage(err));
    } finally {
      setPending(null);
      setPhaseHint(undefined);
    }
  }

  return (
    <Card class="p-3 flex flex-col gap-2" data-testid={`listing-row-${listingIdx.toString()}`}>
      <div class="flex items-start justify-between gap-2">
        <div>
          <h5 class="m-0">
            <Link
              href={`/listings/${listingIdx.toString()}`}
              class="text-base-content no-underline hover:text-primary"
            >
              {title}
            </Link>
          </h5>
          <div class="text-sm text-base-content/70">
            #{listingIdx.toString()} · stake {stakeEth} ETH · {listing.liveEscrowCount.toString()}{" "}
            live escrow{listing.liveEscrowCount === 1 ? "" : "s"}
            {!isActive && (
              <span class="badge badge-info badge-sm ml-2">
                {listingStatusLabel(Number(listing.status))}
              </span>
            )}
            {isActive && isUnderStaked(listing) && (
              <span class="badge badge-warning badge-sm ml-2">under-staked</span>
            )}
            {uploadChecking ? (
              <span class="ml-2 inline-flex items-center gap-1 text-base-content/60">
                <span class="loading loading-spinner loading-xs" /> checking upload…
              </span>
            ) : (
              uploadUnfinished && (
                <span class="badge badge-warning badge-sm ml-2">upload unfinished</span>
              )
            )}
          </div>
          {listingRating && listingRating.count > 0n && (
            <div class="text-sm mt-0.5">
              <RatingBadge rating={listingRating} />
            </div>
          )}
        </div>
        {isActive && (
          <BusyButton
            busy={pending === "delist"}
            disabled={!writesReady || !canDelist || pending !== null}
            class="btn-error btn-sm"
            onClick={onDelist}
          >
            {pending === "delist" ? "Delisting…" : "Delist"}
          </BusyButton>
        )}
      </div>
      {uploadUnfinished && (
        <div class="alert alert-warning flex flex-col sm:flex-row sm:items-center gap-2">
          <span class="grow">
            Its Arweave bundle never finished uploading — the listing page can't load until you
            resume it.
          </span>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            disabled={!writesReady || pending !== null}
            onClick={() => setRecoverOpen(true)}
          >
            Finish upload
          </button>
        </div>
      )}
      {!canDelist && (
        <p class="text-sm text-base-content/60 m-0">
          Cannot delist while {listing.liveEscrowCount.toString()} escrow
          {listing.liveEscrowCount === 1 ? " is" : "s are"} live.
        </p>
      )}
      {isActive && (
        <form onSubmit={onTopUp} class="flex flex-col sm:flex-row gap-2 sm:items-center">
          <label
            class={`input input-bordered input-sm flex items-center gap-2 grow${
              topUpError ? " input-error" : ""
            }`}
          >
            <input
              type="text"
              inputmode="decimal"
              class="grow"
              placeholder="0.01"
              value={topUpEth}
              onInput={(e) => setTopUpEth((e.target as HTMLInputElement).value)}
              disabled={!writesReady || pending !== null}
            />
            <span class="text-base-content/60">ETH</span>
          </label>
          <BusyButton
            type="submit"
            busy={pending === "top-up"}
            disabled={!writesReady || pending !== null}
            class="btn-primary btn-sm"
          >
            {pending === "top-up" ? "Topping up…" : "Top up stake"}
          </BusyButton>
        </form>
      )}
      {isActive && topUpError && <p class="text-sm text-error m-0">{topUpError}</p>}
      {(pending === "top-up" || pending === "delist") && phaseHint && (
        <p class="text-sm text-base-content/60 m-0" aria-live="polite">
          {phaseHint}
        </p>
      )}
      {actionError && (
        <div class="alert alert-error text-sm">
          <span>{actionError}</span>
        </div>
      )}
      {isActive && (
        <button
          type="button"
          class="btn btn-sm btn-neutral self-start"
          disabled={!writesReady || !canDelist || pending !== null}
          onClick={() => setRelistOpen(true)}
          title={
            canDelist
              ? undefined
              : "Re-list requires no live escrows on the old listing (same constraint as Delist)."
          }
        >
          Re-list with different stake
        </button>
      )}
      {relistOpen && (
        <RelistModal
          row={row}
          getDeps={getDeps}
          onClose={() => setRelistOpen(false)}
          onDone={() => {
            setRelistOpen(false);
            onActionDone();
          }}
          setPending={(p) => setPending(p)}
        />
      )}
      {recoverOpen && (
        <RecoverUploadModal
          row={row}
          getDeps={getDeps}
          onClose={() => setRecoverOpen(false)}
          onDone={() => {
            setRecoverOpen(false);
            onActionDone();
          }}
          setPending={(p) => setPending(p)}
        />
      )}
      {delistConfirmOpen && (
        <div class="modal modal-open" role="dialog">
          <div class="modal-box max-w-lg">
            <h3 class="font-bold text-lg m-0 mb-2">Delist “{title}”?</h3>
            <p class="text-sm text-base-content/70 m-0">
              The listing will be removed from the marketplace and its {stakeEth} ETH stake refunded
              to your wallet.
            </p>
            <div class="modal-action">
              <button
                type="button"
                class="btn btn-ghost"
                onClick={() => setDelistConfirmOpen(false)}
              >
                Cancel
              </button>
              <button type="button" class="btn btn-error" onClick={confirmDelist}>
                Delist
              </button>
            </div>
          </div>
          <div class="modal-backdrop" onClick={() => setDelistConfirmOpen(false)} />
        </div>
      )}
      {/* Scan a listing's escrows when it has a live (unsettled) escrow — an
          ACTIVE dispute — OR it is Sold (status 1): a single-copy-sold /
          sold-out listing whose only dispute has terminally RESOLVED has
          `liveEscrowCount` back to 0, but the publisher still needs its
          outcome + history (M24.4). Other statuses (Active with no live escrow,
          Delisted) have nothing to surface, so the scan stays skipped. */}
      {(listing.liveEscrowCount > 0 || Number(listing.status) === 1) && (
        <ListingDisputes
          listingIdx={listingIdx}
          listing={listing}
          refreshNonce={refreshNonce}
          onActiveDisputes={onActiveDisputes}
        />
      )}
    </Card>
  );
}

interface ListingDisputesProps {
  readonly listingIdx: ListingIdx;
  readonly listing: ListingData;
  readonly refreshNonce: number;
  /** D7: lift this listing's live (active) dispute count to the section header. */
  readonly onActiveDisputes: (listingIdx: bigint, count: number) => void;
}

/** The publisher dispute surface for one listing (M22.7.4; partitioned in M24.4).
 *  Enumerates the listing's escrows via the bounded `CopyPurchased` scan
 *  (`findListingEscrows` — there is no per-listing escrow getter) and partitions
 *  them: ACTIVE disputes (+ lapsed buyer-decision windows) mount the role-aware
 *  `DisputeRowActions`; RESOLVED disputes (terminal `DisputeEnded*`) mount the
 *  read-only `DisputeHistory` (outcome line + lazy round/evidence history) under a
 *  "Resolved disputes" sub-heading — so a sold listing's settled dispute survives
 *  `liveEscrowCount → 0`. Self-gates on Sepolia (`fheWritesEnabled`) — disputes
 *  can't be raised or acted on elsewhere — and renders nothing when the listing
 *  has neither. The `DisputeRowActions` each derive `isSeller` and offer only the
 *  seller-permitted actions (evidence wallet-direct; appeal on a BuyerWins
 *  majority). */
function ListingDisputes({
  listingIdx,
  listing,
  refreshNonce,
  onActiveDisputes,
}: ListingDisputesProps) {
  const { chain } = useChain();
  const publicClient = useViem();
  const features = featuresFor(chain.id);
  const now = useNow();

  const [groups, setGroups] = useState<{
    active: readonly ListingEscrow[];
    resolved: readonly ListingEscrow[];
  }>({ active: [], resolved: [] });
  const [error, setError] = useState(false);

  // Withdraw this listing's contribution to the section's active-dispute badge
  // when the row unmounts (e.g. an infinite-copy listing whose last escrow
  // settled drops below the mount gate) — so a resolved dispute can't leave a
  // stale count behind (D7). `onActiveDisputes`/`listingIdx` are stable, so the
  // cleanup only fires on true unmount.
  useEffect(() => () => onActiveDisputes(listingIdx, 0), [listingIdx, onActiveDisputes]);

  useEffect(() => {
    if (!features.fheWritesEnabled) {
      setGroups({ active: [], resolved: [] });
      onActiveDisputes(listingIdx, 0);
      return;
    }
    let cancelled = false;
    setError(false);
    (async () => {
      try {
        const found = await findListingEscrows(listingIdx, { publicClient, chainId: chain.id });
        if (!cancelled) {
          // Partition the listing's escrows. ACTIVE = ones the publisher can act
          // on: a LIVE dispute, plus (M24.2/M1) a lapsed buyer-decision window with
          // no dispute raised → the publisher can claim the escrowed payment
          // (`claimPassedDeadline`). RESOLVED (M24.4) = terminal `DisputeEnded*` —
          // read-only outcome + history, which survive `liveEscrowCount → 0` on a
          // sold listing. Other statuses (Reviewed, never-lapsed) are dropped.
          // Partition at fetch time (not the ticking `now`) so it doesn't re-run
          // every second; a freshly-lapsed escrow enters the active set on the next
          // Refresh, matching the existing manual-refresh model.
          const nowSec = Math.floor(Date.now() / 1000);
          const active = found.filter((e) => {
            const status = Number(e.escrow.status);
            if (DISPUTE_ACTIVE_STATUSES.has(status)) return true;
            return (
              status === ESCROW_STATUS.AwaitingBuyerDecision &&
              Number(e.escrow.disputeDeadline) <= nowSec
            );
          });
          const resolved = found.filter((e) => isResolvedDispute(Number(e.escrow.status)));
          setGroups({ active, resolved });
          onActiveDisputes(listingIdx, active.length);
        }
      } catch (err) {
        console.error("ListingDisputes: read failed", err);
        if (!cancelled) {
          setError(true);
          // Couldn't determine — don't assert a dispute exists (avoid a false badge).
          onActiveDisputes(listingIdx, 0);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    listingIdx,
    publicClient,
    chain.id,
    features.fheWritesEnabled,
    refreshNonce,
    onActiveDisputes,
  ]);

  if (!features.fheWritesEnabled) return null;
  if (groups.active.length === 0 && groups.resolved.length === 0) {
    return error ? (
      <p class="text-sm text-error m-0">Couldn't load dispute status for this listing.</p>
    ) : null;
  }

  return (
    <div class="border-t border-base-content/15 pt-2 mt-1 flex flex-col gap-2">
      {groups.active.length > 0 && (
        <>
          <h6 class="m-0 text-sm font-semibold">
            Disputes on this listing ({groups.active.length})
          </h6>
          <p class="text-sm text-base-content/60 m-0">
            Submitting evidence is a direct wallet action; appealing a buyer-win verdict routes
            through your burner proxy — keep the burner funded.
          </p>
          <FundingSplit />
          {groups.active.map((e) => (
            <DisputeRowActions
              key={e.escrowId.toString()}
              row={{ listingIdx, escrowId: e.escrowId, escrow: e.escrow, listing }}
              now={now}
              refreshNonce={refreshNonce}
            />
          ))}
        </>
      )}
      {groups.resolved.length > 0 && (
        <>
          <h6 class="m-0 text-sm font-semibold">Resolved disputes ({groups.resolved.length})</h6>
          {groups.resolved.map((e) => (
            <DisputeHistory
              key={e.escrowId.toString()}
              escrowId={e.escrowId}
              status={Number(e.escrow.status)}
              isBuyer={false}
              now={now}
              collapsedFallback={e.wasFallback}
            />
          ))}
        </>
      )}
    </div>
  );
}

interface RelistModalProps {
  readonly row: OwnedRow;
  readonly getDeps: () => StakeOpDeps | null;
  readonly onClose: () => void;
  readonly onDone: () => void;
  readonly setPending: (p: "relist" | null) => void;
}

function RelistModal({ row, getDeps, onClose, onDone, setPending }: RelistModalProps) {
  const { listingIdx, listing } = row;
  const oldStakeEth = formatEther(listing.stakedWei);
  // Relist re-runs `createListing`, which re-snapshots the stake cost at the
  // LIVE price — suggest against the same live `weiPerCent`, not a stale $2000.
  const { weiPerCent } = useWeiPerCent();
  const suggestedEth =
    weiPerCent !== null ? formatEther(suggestedStakeWei(listing.priceCentsUSD, weiPerCent)) : null;

  const [stakeEth, setStakeEth] = useState(oldStakeEth);
  const [privateFile, setPrivateFile] = useState<File | null>(null);
  const [publicMd, setPublicMd] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [walletPopupNeeded, setWalletPopupNeeded] = useState(false);
  const [publicLoading, setPublicLoading] = useState(true);
  const [recovering, setRecovering] = useState(false);
  const [recoverPhase, setRecoverPhase] = useState<RecoverPrivatePhase | null>(null);
  const [recoverError, setRecoverError] = useState<string | undefined>();
  const [recovered, setRecovered] = useState(false);
  const [uploadPhase, setUploadPhase] = useState<UploadPhase | null>(null);
  // Batch-phase hint shown on the submit button until the upload phase takes
  // over (the batch — provisioning, simulate, mining wait — precedes the
  // Turbo re-upload, so the two never overlap).
  const [stakeHint, setStakeHint] = useState<string | null>(null);

  const newStakeWei = useMemo(() => {
    const t = stakeEth.trim();
    if (!/^\d+(\.\d+)?$/.test(t)) return null;
    try {
      return parseEther(t as `${number}`);
    } catch {
      return null;
    }
  }, [stakeEth]);

  useEffect(() => {
    setWalletPopupNeeded(newStakeWei !== null && newStakeWei > listing.stakedWei);
  }, [newStakeWei, listing.stakedWei]);

  // Public description is plaintext on Arweave — pre-fill it on open with no
  // wallet prompt. The gateway-fallback fetch handles fresh uploads.
  useEffect(() => {
    let cancelled = false;
    setPublicLoading(true);
    (async () => {
      try {
        const md = await fetchPublicMd(listing.manifestId);
        if (!cancelled) setPublicMd(md);
      } catch {
        // Leave empty — the user can type the description manually.
      } finally {
        if (!cancelled) setPublicLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [listing.manifestId]);

  async function onRecoverPrivate() {
    setRecoverError(undefined);
    const deps = getDeps();
    if (!deps) {
      setRecoverError("Wallet/burner not ready");
      return;
    }
    setRecovering(true);
    try {
      const signTypedData = deps.walletClient.signTypedData.bind(
        deps.walletClient
      ) as unknown as FheSignTypedDataFn;
      const recovered = await recoverPrivateFile({
        keyCt: listing.keyCt,
        manifestId: listing.manifestId,
        walletAddr: deps.walletAddr,
        signTypedData,
        chainId: deps.chainId,
        onPhase: setRecoverPhase,
      });
      setPrivateFile(
        // Cast mirrors aes.ts: the recovered Uint8Array is ArrayBuffer-backed
        // at runtime, but TS widens it to `ArrayBufferLike` (incl. SAB). The
        // recovered name/type (M25.1 header; undefined for legacy listings) carry
        // through, so the re-listed copy preserves the original filename.
        new File(
          [recovered.bytes as unknown as BlobPart],
          recovered.fileName ?? `previous-listing-${listingIdx}.bin`,
          { type: recovered.contentType ?? "application/octet-stream" }
        )
      );
      setRecovered(true);
    } catch (err) {
      setRecoverError(friendlyRecoverError(err));
    } finally {
      setRecovering(false);
      setRecoverPhase(null);
    }
  }

  async function onSubmit(e: Event) {
    e.preventDefault();
    setError(undefined);
    if (newStakeWei === null) {
      setError("Enter a valid ETH stake amount");
      return;
    }
    if (!privateFile) {
      setError("Add the private file — recover it from the previous listing or upload manually");
      return;
    }
    if (publicMd.trim().length === 0) {
      setError("Public description is required");
      return;
    }
    const deps = getDeps();
    if (!deps) {
      setError("Wallet/burner not ready");
      return;
    }

    setBusy(true);
    setPending("relist");
    try {
      const fileBytes = new Uint8Array(await privateFile.arrayBuffer());
      const form: PublishFormInputs = {
        title: hexToString(listing.title).replace(/\0/g, ""),
        priceCentsUSD: listing.priceCentsUSD,
        copies: listing.copies as 0 | 1 | 2,
        releaseStrategy: listing.releaseStrategy as 0 | 1 | 2,
        numCopies: BigInt(listing.numCopies),
        publicMd: new TextEncoder().encode(publicMd),
        privateFile: fileBytes,
        // Carry the (recovered or freshly-picked) file's name/MIME so the
        // re-listed copy's download restores them too (M25.1).
        fileName: privateFile.name,
        contentType: privateFile.type,
        extraStakeWei: newStakeWei,
      };
      const preflight = await runPreflight(form, {
        burner: deps.burner,
        walletAddr: deps.walletAddr,
        chainId: deps.chainId,
      });
      const [balance, fees] = await Promise.all([
        deps.publicClient.getBalance({ address: deps.burner.address }),
        deps.publicClient.estimateFeesPerGas(),
      ]);
      const maxFeePerGas = fees.maxFeePerGas;
      if (typeof maxFeePerGas !== "bigint") {
        throw new Error("EIP-1559 fees not available on this chain");
      }
      await relistWithDifferentStake(
        {
          oldListingIdx: listingIdx,
          oldStakedWei: listing.stakedWei,
          newCreateArgs: preflight.formArgs,
          burnerBalanceWei: balance,
          maxFeePerGas,
          turboTopUpWei: preflight.turboTopUpWei,
          onPhase: (p) => setStakeHint(stakePhaseHint(p)),
        },
        deps
      );
      setStakeHint(null);

      // relistWithDifferentStake commits the new Listing.manifestId on-chain
      // but bypasses commitListing, leaving the freshly-signed bundle that
      // runPreflight persisted to IDB stuck at status "preflight" and never
      // uploaded — so the re-listed item's public.md / private.enc /
      // metaEvidence all 404. Flip the row to "committed" and drive the same
      // upload path the publish flow uses: resumeUpload self-funds the Turbo
      // top-up (from the wallet-forwarded burner balance), waits for crediting,
      // then streams the four data items. On failure the row stays
      // "committed"/"uploading" so the pending-uploads banner can resume it.
      await markPendingUploadStatus(preflight.manifestId, "committed");
      await resumeUpload(
        { id: preflight.manifestId },
        {
          burner: deps.burner,
          chainId: deps.chainId,
          publicClient: deps.publicClient,
          onPhase: setUploadPhase,
        }
      );
      onDone();
    } catch (err: any) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
      setPending(null);
      setUploadPhase(null);
      setStakeHint(null);
    }
  }

  return (
    <div class="modal modal-open">
      <div class="modal-box max-w-lg">
        <h3 class="font-bold text-lg m-0 mb-2">Re-list with different stake</h3>
        <p class="text-sm text-base-content/70 mb-3">
          Delist + create as a single burner-signed tx. Old stake ({oldStakeEth} ETH) refunds to the
          proxy and funds the new listing's <code>msg.value</code> in the same batch.
        </p>
        <form onSubmit={onSubmit} class="flex flex-col gap-3" novalidate>
          <label class="form-control w-full">
            <div class="label">
              <span class="label-text">New stake (ETH)</span>
              <span class="label-text-alt text-base-content/60">
                suggested {suggestedEth ?? "…"} ETH
              </span>
            </div>
            <input
              type="text"
              inputmode="decimal"
              class="input input-bordered"
              value={stakeEth}
              onInput={(e) => setStakeEth((e.target as HTMLInputElement).value)}
              disabled={busy}
            />
          </label>
          <div class="flex flex-col gap-1">
            <BusyButton
              busy={recovering}
              disabled={busy || recovering}
              class="btn-sm btn-neutral self-start"
              onClick={onRecoverPrivate}
            >
              {recovering
                ? recoverPhaseLabel(recoverPhase)
                : recovered
                  ? "Re-load file from previous listing"
                  : "Recover & pre-fill from previous listing"}
            </BusyButton>
            <p class="text-sm text-base-content/60 m-0">
              Downloads &amp; decrypts your original file (one wallet signature) — or upload it
              manually below.
            </p>
            {recoverError && <p class="text-sm text-error m-0">{recoverError}</p>}
            <PrivateFilePicker file={privateFile} onChange={setPrivateFile} />
          </div>
          <label class="form-control w-full">
            <div class="label">
              <span class="label-text">Public description (Markdown)</span>
              {publicLoading && (
                <span class="label-text-alt text-base-content/60">
                  <span class="loading loading-spinner loading-xs" /> loading…
                </span>
              )}
            </div>
            <textarea
              class="textarea textarea-bordered"
              rows={4}
              value={publicMd}
              onInput={(e) => setPublicMd((e.target as HTMLTextAreaElement).value)}
              disabled={busy}
            />
          </label>
          {walletPopupNeeded && (
            <div class="alert alert-info text-sm">
              <span>
                New stake exceeds old stake — one wallet popup will top up the burner before the
                batch.
              </span>
            </div>
          )}
          {!walletPopupNeeded && (
            <div class="alert alert-success text-sm">
              <span>
                New stake covered by the old-listing refund. A small wallet top-up may still be
                requested to fund the Arweave re-upload.
              </span>
            </div>
          )}
          {error && (
            <div class="alert alert-error text-sm">
              <span>{error}</span>
            </div>
          )}
          <div class="modal-action">
            <button type="button" class="btn btn-ghost" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <BusyButton type="submit" busy={busy} class="btn-primary" spinnerClass="loading-sm">
              {busy
                ? uploadPhase
                  ? uploadPhaseLabel(uploadPhase)
                  : (stakeHint ?? "Re-listing…")
                : "Re-list"}
            </BusyButton>
          </div>
        </form>
      </div>
      <div class="modal-backdrop" onClick={busy ? undefined : onClose} />
    </div>
  );
}

interface RecoverUploadModalProps {
  readonly row: OwnedRow;
  readonly getDeps: () => StakeOpDeps | null;
  readonly onClose: () => void;
  readonly onDone: () => void;
  readonly setPending: (p: "finish-upload" | null) => void;
}

/** M15 cross-device brick recovery. The on-chain Listing exists but its four
 *  Arweave data items never finished uploading. Unlike RelistModal (which
 *  re-encrypts under a FRESH key for a NEW listing), this reproduces the
 *  byte-identical bundle for the SAME listing: userDecrypt the AES key, re-use
 *  the on-chain iv + keyCt, re-supply the original markdown + private file,
 *  rebuild (manifest-id verified against chain), then resume the upload. */
function RecoverUploadModal({
  row,
  getDeps,
  onClose,
  onDone,
  setPending,
}: RecoverUploadModalProps) {
  const { listingIdx, listing } = row;

  // Recovered AES key — held in a ref (never React state) and zeroed after
  // submit + on unmount, so it never lingers in the component tree.
  const keyRef = useRef<Uint8Array | null>(null);
  const [privateFile, setPrivateFile] = useState<File | null>(null);
  const [publicMd, setPublicMd] = useState("");
  const [publicLoading, setPublicLoading] = useState(true);
  const [recovering, setRecovering] = useState(false);
  const [recoverPhase, setRecoverPhase] = useState<RecoverPrivatePhase | null>(null);
  const [recoverError, setRecoverError] = useState<string | undefined>();
  const [keyRecovered, setKeyRecovered] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [uploadPhase, setUploadPhase] = useState<UploadPhase | null>(null);

  // Public description is plaintext on Arweave — pre-fill it on open with no
  // wallet prompt. In the brick case it may itself be missing; leave empty.
  useEffect(() => {
    let cancelled = false;
    setPublicLoading(true);
    (async () => {
      try {
        const md = await fetchPublicMd(listing.manifestId);
        if (!cancelled) setPublicMd(md);
      } catch {
        // Not uploaded yet — the user re-supplies the description.
      } finally {
        if (!cancelled) setPublicLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [listing.manifestId]);

  // Zero the recovered key on unmount (modal closed mid-flow).
  useEffect(() => {
    return () => {
      keyRef.current?.fill(0);
      keyRef.current = null;
    };
  }, []);

  async function onRecoverKey() {
    setRecoverError(undefined);
    const deps = getDeps();
    if (!deps) {
      setRecoverError("Wallet/burner not ready");
      return;
    }
    setRecovering(true);
    try {
      const signTypedData = deps.walletClient.signTypedData.bind(
        deps.walletClient
      ) as unknown as FheSignTypedDataFn;
      setRecoverPhase("awaiting-signature");
      const key = await userDecrypt({
        handle: listing.keyCt,
        contractAddress: FHEListingsGate.address as `0x${string}`,
        wallet: deps.walletAddr,
        signTypedData,
        network: rpcUrlsFor(deps.chainId)[0],
        chainId: deps.chainId,
      });
      keyRef.current?.fill(0); // discard any prior recovered key
      keyRef.current = key;
      setKeyRecovered(true);
      // Opportunistic private-file pre-fill: only works if private.enc reached
      // Arweave before the device died (item 2 of 4). A 404 is the common brick
      // case — leave the file for manual re-supply via PrivateFilePicker.
      try {
        setRecoverPhase("fetching");
        const blob = await fetchPrivateEnc(listing.manifestId);
        setRecoverPhase("decrypting");
        // Strip the M25.1 metadata header so the pre-filled File carries the
        // original name/type and `rebuildRecoveryBundle`'s with-header attempt
        // reproduces the bundle (legacy listings strip to no name → raw bytes).
        const { bytes, fileName, contentType } = stripFileHeader(
          await decryptPrivate({ key, blob })
        );
        setPrivateFile(
          new File([bytes as unknown as BlobPart], fileName ?? `listing-${listingIdx}.bin`, {
            type: contentType ?? "application/octet-stream",
          })
        );
      } catch {
        // private.enc not on Arweave yet — manual re-supply below.
      }
    } catch (err) {
      setRecoverError(friendlyRecoverError(err));
    } finally {
      setRecovering(false);
      setRecoverPhase(null);
    }
  }

  async function onSubmit(e: Event) {
    e.preventDefault();
    setError(undefined);
    if (keyRef.current === null) {
      setError("Recover the AES key first — one wallet signature.");
      return;
    }
    if (!privateFile) {
      setError("Re-supply the original private file — recover it above or upload it manually.");
      return;
    }
    if (publicMd.trim().length === 0) {
      setError("Re-supply the original public description.");
      return;
    }
    const deps = getDeps();
    if (!deps) {
      setError("Wallet/burner not ready");
      return;
    }

    setBusy(true);
    setPending("finish-upload");
    try {
      const fileBytes = new Uint8Array(await privateFile.arrayBuffer());
      // Rebuild the byte-identical bundle and verify it hashes to the on-chain
      // manifestId before staging anything (fail-safe on mismatched inputs).
      const bundle = await rebuildRecoveryBundle({
        signer: deps.burner.ethereumSigner,
        key: keyRef.current,
        ivHex: listing.iv,
        fheHandleHex: listing.keyCt,
        title: hexToString(listing.title).replace(/\0/g, ""),
        priceCentsUSD: listing.priceCentsUSD,
        copies: listing.copies as 0 | 1 | 2,
        releaseStrategy: listing.releaseStrategy as 0 | 1 | 2,
        numCopies: formNumCopiesFromChain(listing.copies, BigInt(listing.numCopies)),
        publicMd: new TextEncoder().encode(publicMd),
        privateFile: fileBytes,
        // The original publish encoded these into the plaintext header; supply
        // them so the with-header reproduction attempt matches (M25.1).
        fileName: privateFile.name,
        contentType: privateFile.type,
        expectedManifestId: listing.manifestId,
      });
      const { id } = await stageRecoveryUpload({
        bundle,
        burner: deps.burner,
        walletAddr: deps.walletAddr,
        proxyAddr: deps.proxyAddr,
        chainId: deps.chainId,
        ivHex: listing.iv,
      });
      // resumeUpload self-funds a fresh Turbo top-up only if the burner's
      // balance is short (the deterministic burner is often already credited
      // from the original publish → immediate upload), then streams 4 items.
      await resumeUpload(
        { id },
        {
          burner: deps.burner,
          chainId: deps.chainId,
          publicClient: deps.publicClient,
          onPhase: setUploadPhase,
        }
      );
      onDone();
    } catch (err: any) {
      if (err instanceof RecoveryManifestMismatchError) {
        setError(
          "Those files don't match this listing — re-supply the original markdown and private file."
        );
      } else {
        setError(friendlyRecoverError(err));
      }
    } finally {
      keyRef.current?.fill(0);
      keyRef.current = null;
      setKeyRecovered(false);
      setBusy(false);
      setPending(null);
      setUploadPhase(null);
    }
  }

  return (
    <div class="modal modal-open">
      <div class="modal-box max-w-lg">
        <h3 class="font-bold text-lg m-0 mb-2">Finish upload</h3>
        <p class="text-sm text-base-content/70">
          This listing is committed on-chain but its Arweave bundle never finished uploading.
          Recover the AES key (one wallet signature) and re-supply the <strong>original</strong>{" "}
          markdown + private file to rebuild the exact same bundle and resume the upload.
        </p>
        <form onSubmit={onSubmit} class="flex flex-col gap-3" novalidate>
          <div class="flex flex-col gap-1">
            <BusyButton
              busy={recovering}
              disabled={busy || recovering}
              class="btn-sm btn-neutral self-start"
              onClick={onRecoverKey}
            >
              {recovering
                ? recoverPhaseLabel(recoverPhase)
                : keyRecovered
                  ? "Re-recover key & file"
                  : "Recover key & pre-fill"}
            </BusyButton>
            <p class="text-sm text-base-content/60 pt-2">
              One wallet signature. Pre-fills your original file if it reached Arweave — otherwise
              upload it manually below.
            </p>
            {recoverError && <p class="text-sm text-error m-0">{recoverError}</p>}
            <PrivateFilePicker file={privateFile} onChange={setPrivateFile} />
          </div>
          <label class="form-control w-full">
            <div class="label">
              <span>Public description (Markdown)</span>
              {publicLoading && (
                <>
                  <span class="loading loading-spinner loading-xs" />
                  <span class="text-base-content/60">loading…</span>
                </>
              )}
            </div>
            <textarea
              class="textarea textarea-bordered"
              rows={4}
              value={publicMd}
              onInput={(e) => setPublicMd((e.target as HTMLTextAreaElement).value)}
              disabled={busy}
            />
          </label>
          {error && (
            <div class="alert alert-error text-sm">
              <span>{error}</span>
            </div>
          )}
          <div class="modal-action">
            <button type="button" class="btn btn-ghost" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <BusyButton
              type="submit"
              busy={busy}
              disabled={busy || !keyRecovered}
              class="btn-primary"
              spinnerClass="loading-sm"
            >
              {busy
                ? uploadPhase
                  ? uploadPhaseLabel(uploadPhase)
                  : "Finishing…"
                : "Finish upload"}
            </BusyButton>
          </div>
        </form>
      </div>
      <div class="modal-backdrop" onClick={busy ? undefined : onClose} />
    </div>
  );
}

function recoverPhaseLabel(phase: RecoverPrivatePhase | null): string {
  switch (phase) {
    case "awaiting-signature":
      return "Approve in wallet…";
    case "fetching":
      return "Downloading…";
    case "decrypting":
      return "Decrypting…";
    default:
      return "Recovering…";
  }
}

/** Re-list upload progress (post-commit). Mirrors the publish status panel's
 *  phase copy so the modal can stay open through Turbo crediting + the four
 *  data-item uploads instead of a bare spinner. */
/** Map a recovery failure to user-facing copy. Recovery is always optional —
 *  every branch leaves the manual upload path available. */
function friendlyRecoverError(err: unknown): string {
  const msg = errMessage(err);
  if (/user rejected|user denied|rejected the request|\b4001\b/i.test(msg)) {
    return "Signature declined — recover again or upload the file manually.";
  }
  if (/operation-specific|integrity|gcm|tag|too short/i.test(msg)) {
    return "The downloaded file failed its integrity check — upload it manually.";
  }
  if (/gateway|fetch|http|network|aborted/i.test(msg)) {
    return "Couldn't reach the Arweave gateway — try again or upload manually.";
  }
  return msg;
}
