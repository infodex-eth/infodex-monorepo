// Per-listing stake input (M13, post-SR1+SR3).
//
// Publisher enters the wei amount their listing carries — the contract
// reads it from `msg.value` on `createListing` (via the burner proxy)
// and snapshots `snapshotCourtCostWei + snapshotDeterrenceWei` into the
// listing. SR3 routes anything below that snapshot into the under-staked
// sentinel (`getListings(3, …)`); we tell the publisher that's where
// their listing lands but do NOT block the form — the under-staked feed
// exists by design.

import { useMemo } from "preact/hooks";
import { formatEther, parseEther } from "viem";
import { stakeThresholdWei, suggestedStakeWei } from "@/lib/publish";
import { Tooltip } from "@/components/ui";

interface Props {
  /** ETH-formatted string the publisher types into the input. */
  value: string;
  onInput: (next: string) => void;
  /** Listing price in cents — drives the suggested-stake default. */
  priceCentsUSD: bigint;
  /** Live `weiPerCent` (`weiPerCentFrom(ethPriceUsd8Dec())`), or null while the
   *  on-chain price read is in flight. The suggestion must track the live price
   *  the contract will snapshot at create time. */
  weiPerCent: bigint | null;
  /** True once the user has accepted the suggested default; used so we
   *  don't trample manual edits on every keystroke. */
  onUseSuggestion: () => void;
  error?: string;
}

function tryParseWei(s: string): bigint | null {
  const t = s.trim();
  if (t.length === 0) return null;
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  try {
    return parseEther(t as `${number}`);
  } catch {
    return null;
  }
}

export function StakeInput({
  value,
  onInput,
  priceCentsUSD,
  weiPerCent,
  onUseSuggestion,
  error,
}: Props) {
  const recommendedWei = useMemo(
    () => (weiPerCent !== null ? suggestedStakeWei(priceCentsUSD, weiPerCent) : null),
    [priceCentsUSD, weiPerCent]
  );
  const recommendedEth = useMemo(
    () => (recommendedWei !== null ? formatEther(recommendedWei) : null),
    [recommendedWei]
  );

  const parsedWei = useMemo(() => tryParseWei(value), [value]);
  // Warn against the EXACT contract threshold, not the buffered suggestion —
  // a hand-typed stake that just clears the cutoff is not under-staked.
  const thresholdWei = useMemo(
    () => (weiPerCent !== null ? stakeThresholdWei(priceCentsUSD, weiPerCent) : null),
    [priceCentsUSD, weiPerCent]
  );
  const underStaked = parsedWei !== null && thresholdWei !== null && parsedWei < thresholdWei;

  return (
    <div class="form-control w-full">
      <div class="label gap-0 flex flex-col items-start">
        <span class="label-text inline-flex gap-1">
          Stake (ETH)
          <Tooltip tip="The ETH you lock to back disputes on this listing — it covers the snapshot court cost plus deterrence. Stake below that threshold and the listing lands in the low-trust feed; the suggestion adds a little headroom for ETH-price drift while you publish." />
        </span>
        {/* daisyUI 5's .label sets white-space:nowrap — undo it here or this
            long hint can't wrap and extrudes past the form on small screens */}
        <span class="text-base-content/60 whitespace-normal">
          recommended {recommendedEth ?? "…"} ETH (court cost + deterrence + price-drift headroom)
        </span>
      </div>
      <label class={`input input-bordered flex items-center gap-2${error ? " input-error" : ""}`}>
        <input
          type="text"
          inputmode="decimal"
          class="grow"
          data-testid="stake-input"
          value={value}
          onInput={(e) => onInput((e.target as HTMLInputElement).value)}
          placeholder={recommendedEth ?? ""}
        />
        <span class="text-base-content/60">ETH</span>
        <button type="button" class="btn btn-sm btn-ghost" onClick={onUseSuggestion}>
          Use suggested
        </button>
      </label>
      {error && (
        <div class="label">
          <span class="text-error">{error}</span>
        </div>
      )}
      {!error && underStaked && (
        <div class="alert alert-warning mt-2 text-sm">
          <span>
            This listing is under-staked — it will be posted to the low-trust feed and may not be
            shown to buyers paginating the default feed. Click <em>Use suggested</em> to fully cover
            the snapshot court cost + deterrence.
          </span>
        </div>
      )}
    </div>
  );
}
