// Publisher profile page (M23.10) — the real `/user/:address` route the listing
// card + detail already link to (until now they fell through to the 404).
//
// ONE on-chain read powers the page: `getPublisherProfile(address)` →
// `(selfAddress, profileManifestId, listingsIdxs)` (M23.1/M23.3). No
// `getSelfPublisher*` enumeration. Guarded branches:
//   - malformed param → render not-found WITHOUT touching the contract;
//   - `NotAPublisher` revert → caught → "not a publisher" empty state (never
//     throws out of the route);
//   - `profileManifestId === zeroHash` → "no profile yet", Arweave fetch skipped;
//   - otherwise fetch the manifest via the gateway-race helper and render it.
// The gallery resolves `listingsIdxs` through a bounded chunked multicall
// (`usePublisherListings`, NOT a `getLogs` scan). The edit surface is gated on
// owner + Sepolia; the read/view path needs neither burner nor Turbo.

import { useEffect, useMemo, useState } from "preact/hooks";
import { Link } from "wouter-preact";
import { getAddress, zeroHash, type Address, type Hex } from "viem";

import { FHEListingsGate } from "@/contracts";
import { fetchProfileManifest } from "@/lib/arweave/fetch";
import { featuresFor } from "@/lib/chain-config";
import { errMessage } from "@/lib/fmt";
import { listingRatingAverage } from "@/lib/purchase";
import { isEmptyProfile, type ProfileManifest } from "@/lib/profile";
import { usePublisherListings } from "@/lib/listings/use-publisher-listings";
import { isNotAPublisher } from "@/lib/listings/publisher";
import { useChain } from "@/components/providers/chain-provider";
import { useViem } from "@/components/providers/viem-provider";
import { useWallet } from "@/components/providers/viem-wallet-provider";
import { ArweaveImage } from "@/components/profile/arweave-image";
import { ProfileEditModal } from "@/components/profile/profile-edit-modal";
import ListingsGroup from "@/components/listings-group";
import { UserPageSkeleton } from "./user-skeleton";
import { RatingBadge } from "@/components/listings/rating-badge";
import { RegisterPublisherButton } from "@/components/listings/register-publisher-button";
import { Card, EmptyState } from "@/components/ui";

interface Props {
  params: { address: string };
}

type ProfileState =
  | { kind: "loading" }
  | { kind: "not-found" }
  | { kind: "error"; message: string }
  | {
      kind: "ok";
      selfAddress: Address;
      profileManifestId: Hex;
      listingsIdxs: readonly bigint[];
    };

/** `getAddress` accepts lower/upper/checksummed hex and throws otherwise — the
 *  one validation between a malformed `/user/:address` param and a contract call. */
function normalizeAddress(raw: string): Address | null {
  try {
    return getAddress(raw);
  } catch {
    return null;
  }
}

const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export default function UserPage({ params }: Props) {
  // Remount on address change. The profile read, manifest fetch, and gallery
  // feed each live in this component's state; without a fresh key, navigating
  // A→B would briefly paint A's content (and its half-finished skeleton timing)
  // under B before B's reads supersede it. A new key = a clean load every time.
  return <UserPageInner key={params.address} params={params} />;
}

function UserPageInner({ params }: Props) {
  const client = useViem();
  const { address: connected } = useWallet();
  const { chain } = useChain();

  const normalized = useMemo(() => normalizeAddress(params.address), [params.address]);

  const [state, setState] = useState<ProfileState>({ kind: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);

  // Single on-chain read. A malformed param short-circuits to not-found with no
  // contract call (Deliverable 1).
  useEffect(() => {
    if (!normalized) {
      setState({ kind: "not-found" });
      return;
    }
    let cancelled = false;
    setState({ kind: "loading" });
    (async () => {
      try {
        const [selfAddress, profileManifestId, listingsIdxs] = await client.readContract({
          address: FHEListingsGate.address,
          abi: FHEListingsGate.abi,
          functionName: "getPublisherProfile",
          args: [normalized],
        });
        if (cancelled) return;
        setState({ kind: "ok", selfAddress, profileManifestId, listingsIdxs });
      } catch (err) {
        if (cancelled) return;
        setState(
          isNotAPublisher(err) ? { kind: "not-found" } : { kind: "error", message: errMessage(err) }
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, normalized, reloadNonce]);

  // Manifest fetch — only when a real (non-zero) pointer exists. `zeroHash`
  // skips the fetch entirely ("no profile yet"); a fetch failure degrades
  // gracefully (gallery still renders).
  const pointer = state.kind === "ok" ? state.profileManifestId : null;
  const [manifest, setManifest] = useState<ProfileManifest | null>(null);
  const [manifestState, setManifestState] = useState<"idle" | "loading" | "ok" | "error">("idle");

  useEffect(() => {
    if (!pointer || pointer === zeroHash) {
      setManifest(null);
      setManifestState("idle");
      return;
    }
    let cancelled = false;
    setManifestState("loading");
    fetchProfileManifest(pointer)
      .then((m) => {
        if (cancelled) return;
        setManifest(m);
        setManifestState("ok");
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("profile manifest fetch failed:", err);
        setManifest(null);
        setManifestState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [pointer]);

  // Gallery feed (bounded multicall seeded from listingsIdxs).
  const galleryIdxs = state.kind === "ok" ? state.listingsIdxs : [];
  const galleryPublisher = state.kind === "ok" ? state.selfAddress : null;
  const feed = usePublisherListings(galleryIdxs, galleryPublisher);

  const [editing, setEditing] = useState(false);

  const isOwner =
    !!connected && !!normalized && connected.toLowerCase() === normalized.toLowerCase();
  const canEdit = isOwner && featuresFor(chain.id).fheWritesEnabled;

  if (state.kind === "loading") {
    return <UserPageSkeleton />;
  }

  if (state.kind === "not-found") {
    return (
      <Card class="p-6">
        <EmptyState
          title="Not a publisher"
          hint={
            normalized
              ? isOwner
                ? "You haven't published any listings yet, so you don't have a profile. Register to set one up before your first listing."
                : `${shortAddr(normalized)} hasn't published any listings, so it has no profile.`
              : "That doesn't look like a valid wallet address."
          }
        >
          <div class="flex flex-wrap items-center justify-center gap-2">
            {isOwner && (
              <RegisterPublisherButton onRegistered={() => setReloadNonce((n) => n + 1)} />
            )}
            <Link href="/listings" class="btn btn-primary btn-sm">
              Browse listings
            </Link>
          </div>
        </EmptyState>
      </Card>
    );
  }

  if (state.kind === "error") {
    return (
      <Card class="p-6 flex flex-col gap-3">
        <div class="alert alert-warning text-sm">
          <span>Couldn't load this profile from the chain. {state.message}</span>
        </div>
        <button
          type="button"
          class="btn btn-primary btn-sm self-start"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          Retry
        </button>
      </Card>
    );
  }

  // state.kind === "ok" — the on-chain read resolved. Hold the full-page
  // skeleton until the page's OTHER async sources (the Arweave manifest and the
  // gallery feed) have ALSO settled for this profile, then paint everything in
  // a single render. Painting each as it arrived made the page reflow several
  // times (backdrop, avatar, bio, rating, cards appearing out of order). A
  // non-null manifest ⇒ resolved; a zero pointer or a fetch error counts as
  // settled too. `feed.loading` is now accurate from the first render.
  const hasPointer = state.profileManifestId !== zeroHash;
  const manifestSettled = !hasPointer || manifest !== null || manifestState === "error";
  if (!manifestSettled || feed.loading) {
    return <UserPageSkeleton />;
  }

  const profileAddr = normalized ?? state.selfAddress;
  const explorerUrl = chain.blockExplorers?.default?.url;
  const showProfile = manifest !== null && !isEmptyProfile(manifest);

  // Client-derived overall rating across the gallery (Σsum / Σcount) — a
  // convenience aggregate, NO new on-chain read (there is no per-publisher
  // rating getter on the ABI).
  let sum = 0n;
  let count = 0n;
  for (const r of feed.ratings.values()) {
    sum += r.sum;
    count += r.count;
  }
  const overall = listingRatingAverage({ sum, count });

  return (
    <div class="flex flex-col gap-6">
      {showProfile && manifest?.backdropUrl && (
        <ArweaveImage
          src={manifest.backdropUrl}
          class="w-full h-40 sm:h-48 object-cover rounded-box"
        />
      )}

      <header class="flex flex-col sm:flex-row sm:items-start gap-4">
        {showProfile && manifest?.avatarUrl && (
          <ArweaveImage
            src={manifest.avatarUrl}
            class="w-20 h-20 rounded-full object-cover border border-light shrink-0"
          />
        )}
        <div class="flex flex-col gap-1 flex-1 min-w-0">
          <h3 class="m-0 wrap-break-word">
            {showProfile && manifest?.displayName ? manifest.displayName : "Publisher"}
          </h3>
          {overall !== null && <RatingBadge rating={{ sum, count }} class="text-sm" />}
          {explorerUrl ? (
            <a
              href={`${explorerUrl}/address/${profileAddr}`}
              target="_blank"
              rel="noreferrer"
              class="font-mono text-sm text-base-content/70 hover:text-primary break-all"
              title={profileAddr}
            >
              {shortAddr(profileAddr)}
            </a>
          ) : (
            <span class="font-mono text-sm text-base-content/70 break-all" title={profileAddr}>
              {shortAddr(profileAddr)}
            </span>
          )}
          {showProfile && manifest?.bio && (
            <p class="text-base-content/80 whitespace-pre-wrap break-words m-0 mt-1">
              {manifest.bio}
            </p>
          )}
        </div>
        {canEdit && (
          <button
            type="button"
            class="btn btn-primary btn-sm self-start sm:ml-auto shrink-0"
            onClick={() => setEditing(true)}
          >
            Edit profile
          </button>
        )}
      </header>

      {!hasPointer && (
        <p class="text-sm text-base-content/60 m-0">This publisher hasn't set up a profile yet.</p>
      )}

      {manifestState === "error" && (
        <div class="alert alert-info text-sm">
          <span>
            Couldn't load this publisher's profile content from Arweave right now — the listings
            below are unaffected.
          </span>
        </div>
      )}

      {showProfile && manifest?.links && manifest.links.length > 0 && (
        <div class="flex flex-wrap gap-2">
          {manifest.links.map((l) => (
            <a
              key={l.url}
              href={l.url}
              target="_blank"
              rel="noreferrer noopener"
              class="btn btn-ghost btn-sm"
            >
              {l.label}
            </a>
          ))}
        </div>
      )}

      <section class="flex flex-col gap-2">
        <h4 class="m-0">Listings ({galleryIdxs.length})</h4>
        {galleryIdxs.length === 0 ? (
          <EmptyState title="No listings yet" hint="This publisher hasn't posted any listings." />
        ) : feed.listings[0].length === 0 ? (
          <EmptyState
            title="Listings unavailable"
            hint="This publisher's listings couldn't be loaded or are no longer active."
          />
        ) : (
          <ListingsGroup
            listings={feed.listings}
            trustValuesBps={feed.trustValuesBps}
            reservedStakeWei={feed.reservedStakeWei}
            publisherLockedStakeWei={feed.publisherLockedStakeWei}
            ratings={feed.ratings}
          />
        )}
      </section>

      {editing && (
        <ProfileEditModal
          current={manifest}
          hasPointer={hasPointer}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            setReloadNonce((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}
