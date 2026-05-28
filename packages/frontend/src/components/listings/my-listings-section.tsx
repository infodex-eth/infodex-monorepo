// "Your listings" account-page section (M13.1).
//
// Filters the unsold + under-staked sentinels (`getListings(0, …)` +
// `getListings(3, …)`) by `listing.publisher === walletAddr` and
// exposes three actions per row:
//   - **Top up stake** (inline ETH amount)
//   - **Delist** (gated on `liveEscrowCount === 0`)
//   - **Re-list with different stake** (bundled delist+create as one
//     `BurnerProxy.executeBatch` per spec §3.2.1; no wallet popup unless
//     the burner is short on the new stake)
//
// All write paths require `featuresFor(chainId).fheWritesEnabled` AND a
// derived burner. Below those gates the section renders an inline
// explainer (mirroring `BurnerGate`'s copy).

import { useEffect, useMemo, useState } from "preact/hooks";
import {
  formatEther,
  hexToString,
  parseEther,
  type Address,
  type ReadContractReturnType,
} from "viem";

import { FHEListingsGate, BurnerProxyFactory } from "@/contracts";
import { useBurner, predictProxyAddress } from "@/lib/burner";
import { featuresFor } from "@/lib/chain-config";
import {
  delistListing,
  relistWithDifferentStake,
  topUpListingStake,
  type StakeOpDeps,
} from "@/lib/listings/manage";
import { runPreflight, suggestedStakeWei, type PublishFormInputs } from "@/lib/publish";
import { useChain } from "../providers/chain-provider";
import { useViem } from "../providers/viem-provider";
import { useWallet } from "../providers/viem-wallet-provider";
import { DeriveBurnerButton } from "../wallet/derive-burner-button";

type GetListingsReturn = ReadContractReturnType<typeof FHEListingsGate.abi, "getListings">;
type ListingData = GetListingsReturn[0][number];
type ListingIdx = GetListingsReturn[1][number];

interface OwnedRow {
  readonly listingIdx: ListingIdx;
  readonly listing: ListingData;
  readonly sentinel: "unsold" | "under-staked";
}

const SENTINELS: ReadonlyArray<{ idx: bigint; kind: OwnedRow["sentinel"] }> = [
  { idx: 0n, kind: "unsold" },
  { idx: 3n, kind: "under-staked" },
];

export function MyListingsSection() {
  const { chain } = useChain();
  const publicClient = useViem();
  const { isConnected, address, wallet } = useWallet();
  const { burner } = useBurner();
  const features = featuresFor(chain.id);

  const [rows, setRows] = useState<readonly OwnedRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);

  useEffect(() => {
    if (!address) {
      setRows([]);
      return;
    }
    setLoading(true);
    (async () => {
      try {
        const collected: OwnedRow[] = [];
        for (const sentinel of SENTINELS) {
          const [listings_, idxs] = await publicClient.readContract({
            address: FHEListingsGate.address,
            abi: FHEListingsGate.abi,
            functionName: "getListings",
            args: [sentinel.idx, 20, false],
          });
          listings_.forEach((listing, i) => {
            if (listing.publisher.toLowerCase() === address.toLowerCase()) {
              collected.push({ listingIdx: idxs[i], listing, sentinel: sentinel.kind });
            }
          });
        }
        setRows(collected);
      } catch (err) {
        console.error("MyListingsSection: read failed", err);
      } finally {
        setLoading(false);
      }
    })();
  }, [publicClient, address, refreshNonce]);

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
      <h4 class="m-0 mb-2">Your listings</h4>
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
      {loading && <p class="text-sm">Loading…</p>}
      {!loading && rows.length === 0 && (
        <p class="text-sm text-base-content/70 m-0">You have no active or under-staked listings.</p>
      )}
      <div class="flex flex-col gap-3">
        {rows.map((row) => (
          <OwnedListingRow
            key={row.listingIdx}
            row={row}
            writesReady={writesReady}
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

interface OwnedListingRowProps {
  readonly row: OwnedRow;
  readonly writesReady: boolean;
  readonly getDeps: () => StakeOpDeps | null;
  readonly onActionDone: () => void;
}

function OwnedListingRow({ row, writesReady, getDeps, onActionDone }: OwnedListingRowProps) {
  const { listingIdx, listing, sentinel } = row;
  const title = hexToString(listing.title).replace(/\0/g, "") || "Untitled";

  const [topUpEth, setTopUpEth] = useState("");
  const [topUpError, setTopUpError] = useState<string | undefined>();
  const [pending, setPending] = useState<"top-up" | "delist" | "relist" | null>(null);
  const [actionError, setActionError] = useState<string | undefined>();
  const [relistOpen, setRelistOpen] = useState(false);

  const stakeEth = formatEther(listing.stakedWei);
  const canDelist = listing.liveEscrowCount === 0;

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
      await topUpListingStake({ listingIdx, addedStakeWei, burnerBalanceWei, maxFeePerGas }, deps);
      setTopUpEth("");
      onActionDone();
    } catch (err: any) {
      setActionError(err?.shortMessage || err?.message || String(err));
    } finally {
      setPending(null);
    }
  }

  async function onDelist() {
    setActionError(undefined);
    const deps = getDeps();
    if (!deps) {
      setActionError("Wallet/burner not ready");
      return;
    }
    if (!confirm(`Delist "${title}"? Stake will be refunded to your burner proxy.`)) return;
    setPending("delist");
    try {
      const { burnerBalanceWei, maxFeePerGas } = await readBurnerSituation(deps);
      await delistListing({ listingIdx, burnerBalanceWei, maxFeePerGas }, deps);
      onActionDone();
    } catch (err: any) {
      setActionError(err?.shortMessage || err?.message || String(err));
    } finally {
      setPending(null);
    }
  }

  return (
    <div class="border border-base-300 rounded-box p-3 flex flex-col gap-2">
      <div class="flex items-start justify-between gap-2">
        <div>
          <div class="font-semibold">{title}</div>
          <div class="text-xs text-base-content/70">
            #{listingIdx.toString()} · stake {stakeEth} ETH · {listing.liveEscrowCount.toString()}{" "}
            live escrow{listing.liveEscrowCount === 1 ? "" : "s"}
            {sentinel === "under-staked" && (
              <span class="badge badge-warning badge-xs ml-2">under-staked</span>
            )}
          </div>
        </div>
        <button
          type="button"
          class="btn btn-error btn-outline btn-sm"
          disabled={!writesReady || !canDelist || pending !== null}
          onClick={onDelist}
        >
          {pending === "delist" ? (
            <>
              <span class="loading loading-spinner loading-xs" />
              Delisting…
            </>
          ) : (
            "Delist"
          )}
        </button>
      </div>
      {!canDelist && (
        <p class="text-xs text-base-content/60 m-0">
          Cannot delist while {listing.liveEscrowCount.toString()} escrow
          {listing.liveEscrowCount === 1 ? " is" : "s are"} live.
        </p>
      )}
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
        <button
          type="submit"
          class="btn btn-primary btn-sm"
          disabled={!writesReady || pending !== null}
        >
          {pending === "top-up" ? (
            <>
              <span class="loading loading-spinner loading-xs" />
              Topping up…
            </>
          ) : (
            "Top up stake"
          )}
        </button>
      </form>
      {topUpError && <p class="text-xs text-error m-0">{topUpError}</p>}
      {actionError && (
        <div class="alert alert-error text-xs">
          <span>{actionError}</span>
        </div>
      )}
      <button
        type="button"
        class="btn btn-ghost btn-sm self-start"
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
  const suggestedEth = formatEther(suggestedStakeWei(listing.priceCentsUSD));

  const [stakeEth, setStakeEth] = useState(oldStakeEth);
  const [privateFile, setPrivateFile] = useState<File | null>(null);
  const [publicMd, setPublicMd] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [walletPopupNeeded, setWalletPopupNeeded] = useState(false);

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

  async function onSubmit(e: Event) {
    e.preventDefault();
    setError(undefined);
    if (newStakeWei === null) {
      setError("Enter a valid ETH stake amount");
      return;
    }
    if (!privateFile) {
      setError("Re-upload the private file (it cannot be reconstructed client-side)");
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
        },
        deps
      );
      onDone();
    } catch (err: any) {
      setError(err?.shortMessage || err?.message || String(err));
    } finally {
      setBusy(false);
      setPending(null);
    }
  }

  return (
    <div class="modal modal-open">
      <div class="modal-box max-w-lg">
        <h3 class="font-bold text-lg m-0 mb-2">Re-list with different stake</h3>
        <p class="text-sm text-base-content/70 m-0 mb-3">
          Delist + create as a single burner-signed tx. Old stake ({oldStakeEth} ETH) refunds to the
          proxy and funds the new listing's <code>msg.value</code> in the same batch.
        </p>
        <form onSubmit={onSubmit} class="flex flex-col gap-3" novalidate>
          <label class="form-control w-full">
            <div class="label">
              <span class="label-text">New stake (ETH)</span>
              <span class="label-text-alt text-base-content/60">suggested {suggestedEth} ETH</span>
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
          <label class="form-control w-full">
            <div class="label">
              <span class="label-text">Re-upload private file</span>
            </div>
            <input
              type="file"
              class="file-input file-input-bordered"
              onChange={(e) => {
                const f = (e.target as HTMLInputElement).files?.[0] ?? null;
                setPrivateFile(f);
              }}
              disabled={busy}
            />
          </label>
          <label class="form-control w-full">
            <div class="label">
              <span class="label-text">Public description (Markdown)</span>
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
            <div class="alert alert-info text-xs">
              <span>
                New stake exceeds old stake — one wallet popup will top up the burner before the
                batch.
              </span>
            </div>
          )}
          {!walletPopupNeeded && (
            <div class="alert alert-success text-xs">
              <span>New stake covered by the old-listing refund — no wallet popup needed.</span>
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
            <button type="submit" class="btn btn-primary" disabled={busy}>
              {busy ? (
                <>
                  <span class="loading loading-spinner loading-sm" />
                  Re-listing…
                </>
              ) : (
                "Re-list"
              )}
            </button>
          </div>
        </form>
      </div>
      <div class="modal-backdrop" onClick={busy ? undefined : onClose} />
    </div>
  );
}
