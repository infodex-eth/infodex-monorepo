// Publish-listing page (M13).
//
// Consumes `usePublishFlow` for the phase-state machine and renders the
// new `MarkdownEditor` / `PrivateFilePicker` / `StakeInput` / `StatusPanel`
// components. The form is wrapped in a `<div class="relative">` so the
// `BurnerGate` can render a form-disabling overlay when prerequisites
// aren't met; once a burner is cached on a chain that supports FHE
// writes, BurnerGate renders only a persistent strip and the form is
// fully interactive.
//
// All M4 / M4.1 stopgap raw-hex Advanced fields (`inputKeyCt`,
// `inputProof`, `iv`, `manifestId`) are gone — `runPreflight` generates
// them deterministically. The wallet sees exactly one popup during
// publish (the pay-from-wallet `fundAndRegister` / value-transfer tx).

import { useEffect, useMemo, useState } from "preact/hooks";
import { parseEther, type PublicClient } from "viem";
import { useWallet } from "../providers/viem-wallet-provider";
import { useChain } from "../providers/chain-provider";
import { useViem } from "../providers/viem-provider";
import { BusyButton, Tooltip } from "@/components/ui";
import { featuresFor, rpcUrlsFor } from "@/lib/chain-config";
import { useBurner } from "@/lib/burner";
import { suggestedStakeWei, warmFheInstance, warmTurboSdk } from "@/lib/publish";
import { readWeiPerCent, useWeiPerCent } from "@/lib/eth-price";
import type { PublishFormInputs } from "@/lib/publish";
import { expandInlineImages, type InlineImageMap } from "@/lib/markdown-images";
import { BurnerGate } from "../publish/burner-gate";
import { MarkdownEditor } from "../publish/markdown-editor";
import { PrivateFilePicker } from "../publish/private-file-picker";
import { StakeInput } from "../publish/stake-input";
import { StatusPanel } from "../publish/status-panel";
import { usePublishFlow } from "../publish/use-publish-flow";

// Solidity order: enum NumCopiesCategory { One, N, Infinite }
const COPIES_OPTIONS = [
  { value: 0, label: "Single copy (One)" },
  { value: 1, label: "Limited run (N copies)" },
  { value: 2, label: "Unlimited (Infinite)" },
] as const;

// Solidity order: enum ReleaseStrategy { SoftFinality, SafeFinality, HardFinality }
const STRATEGY_OPTIONS = [
  { value: 0, label: "Soft finality (fastest, lowest deterrence)" },
  { value: 1, label: "Safe finality" },
  { value: 2, label: "Hard finality (slowest, strongest)" },
] as const;

// Solidity: uint32 private constant MAX_N_COPIES = 1e9;
const MAX_N_COPIES = 1_000_000_000n;
const UINT64_MAX = (1n << 64n) - 1n;

type Copies = 0 | 1 | 2;
type Strategy = 0 | 1 | 2;

interface FormState {
  title: string;
  priceUSD: string;
  publicMd: string;
  /** Full data URLs for images inlined into `publicMd`, keyed by token id.
   *  `publicMd` holds short `...#<id>` tokens; these are expanded back on
   *  submit so the uploaded `/public.md` embeds the real bytes. */
  images: InlineImageMap;
  privateFile: File | null;
  copies: Copies;
  numCopies: string;
  releaseStrategy: Strategy;
  stakeEth: string;
}

const INITIAL_FORM: FormState = {
  title: "",
  priceUSD: "",
  publicMd: "",
  images: {},
  privateFile: null,
  copies: 0,
  numCopies: "",
  releaseStrategy: 0,
  stakeEth: "",
};

type FormErrors = Partial<Record<keyof FormState, string>>;

function parsePriceCents(s: string): { value?: bigint; error?: string } {
  const t = s.trim();
  if (t.length === 0) return { error: "Price is required" };
  if (!/^\d+(\.\d{1,2})?$/.test(t)) {
    return { error: "Use a non-negative number with up to 2 decimal places (e.g. 9.99)" };
  }
  const [dollarsStr, centsRaw = ""] = t.split(".");
  const centsStr = (centsRaw + "00").slice(0, 2);
  try {
    const cents = BigInt(dollarsStr) * 100n + BigInt(centsStr);
    if (cents > UINT64_MAX) return { error: "Price overflows uint64" };
    return { value: cents };
  } catch {
    return { error: "Invalid price" };
  }
}

function validate(form: FormState): { errors: FormErrors; parsed?: PublishFormInputs } {
  const errors: FormErrors = {};

  const titleBytes = new TextEncoder().encode(form.title);
  if (form.title.trim().length === 0) errors.title = "Title is required";
  else if (titleBytes.length > 32)
    errors.title = `Title is too long (${titleBytes.length} bytes; max 32)`;

  const priceParsed = parsePriceCents(form.priceUSD);
  if (priceParsed.error) errors.priceUSD = priceParsed.error;

  let numCopies = 0n;
  if (form.copies === 1) {
    const ncTrim = form.numCopies.trim();
    if (!/^\d+$/.test(ncTrim)) errors.numCopies = "Enter a positive integer";
    else {
      try {
        const n = BigInt(ncTrim);
        if (n === 0n) errors.numCopies = "Must be at least 1";
        else if (n > MAX_N_COPIES) errors.numCopies = `Max ${MAX_N_COPIES.toString()} copies`;
        else numCopies = n;
      } catch {
        errors.numCopies = "Invalid number";
      }
    }
  }

  if (form.publicMd.trim().length === 0) errors.publicMd = "Public Markdown is required";
  if (!form.privateFile) errors.privateFile = "Private file is required";

  let stakeWei = 0n;
  const stakeTrim = form.stakeEth.trim();
  if (stakeTrim.length === 0) {
    errors.stakeEth = "Stake is required (use the suggested default to fully cover court costs)";
  } else if (!/^\d+(\.\d+)?$/.test(stakeTrim)) {
    errors.stakeEth = "Use a non-negative ETH amount (e.g. 0.05)";
  } else {
    try {
      stakeWei = parseEther(stakeTrim as `${number}`);
    } catch {
      errors.stakeEth = "Invalid ETH amount";
    }
  }

  if (Object.keys(errors).length > 0 || !priceParsed.value || !form.privateFile) {
    return { errors };
  }

  return {
    errors,
    parsed: {
      title: form.title,
      priceCentsUSD: priceParsed.value,
      copies: form.copies,
      releaseStrategy: form.releaseStrategy,
      numCopies,
      publicMd: new TextEncoder().encode(expandInlineImages(form.publicMd, form.images)),
      privateFile: new Uint8Array(),
      extraStakeWei: stakeWei,
    },
  };
}

export default function PublishPage() {
  const { chain } = useChain();
  const publicClient = useViem();
  const { wallet, isConnected, address } = useWallet();
  const { burner } = useBurner();
  const features = featuresFor(chain.id);

  const [form, setForm] = useState<FormState>(INITIAL_FORM);
  const [touched, setTouched] = useState<Partial<Record<keyof FormState, boolean>>>({});

  const flow = usePublishFlow({
    burner,
    wallet,
    walletAddr: address,
    walletChain: chain,
    publicClient,
    chainId: chain.id,
  });

  // Start downloading the heavy publish dependencies (Zama FHE relayer SDK +
  // WASM, Turbo SDK — multi-MB) the moment the page opens, instead of when the
  // user clicks Publish. Chain-gated so we never trip the Sepolia-only FHE
  // guard. Fire-and-forget: warmup is best-effort — the real submit path still
  // surfaces failures — and the warmed FHE worker instance + Turbo SDK chunk
  // are reused by `flow.submit` (both memoized per chainId).
  useEffect(() => {
    const f = featuresFor(chain.id);
    if (f.turboEnabled) void warmTurboSdk({ chainId: chain.id }).catch(() => {});
    if (f.fheWritesEnabled) {
      const network = rpcUrlsFor(chain.id)[0];
      if (network) void warmFheInstance({ network, chainId: chain.id }).catch(() => {});
    }
  }, [chain.id]);

  const { errors, parsed } = useMemo(() => validate(form), [form]);

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
    setTouched((t) => ({ ...t, [key]: true }));
  }

  function fieldError(key: keyof FormState): string | undefined {
    return touched[key] ? errors[key] : undefined;
  }

  // Live ETH/USD price (`weiPerCentFrom(ethPriceUsd8Dec())`). The suggested
  // stake must track the SAME price the contract snapshots at create time —
  // a stale $2000 could route a "covered" listing into the under-staked
  // sentinel. Null while the read is in flight (suggestion shows "…"). This is
  // the mount-time read; "Use suggested" re-reads fresh at click.
  const { weiPerCent } = useWeiPerCent();
  const priceCents = useMemo(() => parsePriceCents(form.priceUSD).value ?? 0n, [form.priceUSD]);

  async function onSubmit(e: Event) {
    e.preventDefault();
    setTouched({
      title: true,
      priceUSD: true,
      publicMd: true,
      privateFile: true,
      copies: true,
      numCopies: true,
      releaseStrategy: true,
      stakeEth: true,
    });
    if (!parsed || !form.privateFile) return;

    const fileBytes = new Uint8Array(await form.privateFile.arrayBuffer());
    const fullInputs: PublishFormInputs = {
      ...parsed,
      privateFile: fileBytes,
      // Captured here, where the File is still in hand, and recorded privately in
      // the AES plaintext header so the buyer's download restores name + ext (M25.1).
      fileName: form.privateFile.name,
      contentType: form.privateFile.type,
    };
    await flow.submit(fullInputs);
  }

  function resetForm() {
    setForm(INITIAL_FORM);
    setTouched({});
    flow.reset();
  }

  const publishing =
    flow.phase.kind === "preflighting" ||
    flow.phase.kind === "awaitingWallet" ||
    flow.phase.kind === "broadcasting" ||
    flow.phase.kind === "crediting";

  const submitDisabled =
    publishing ||
    flow.phase.kind === "uploading" ||
    Object.keys(errors).length > 0 ||
    !isConnected ||
    !burner ||
    !features.fheWritesEnabled;

  return (
    <div class="max-w-2xl">
      <h2>Publish a listing</h2>

      <div class="relative">
        <BurnerGate />

        <form onSubmit={onSubmit} class="flex flex-col gap-4" novalidate>
          {/* Title */}
          <label class="form-control w-full">
            <div class="label">
              <span class="label-text">Title</span>
              <span class="label-text-alt text-base-content/60">
                {new TextEncoder().encode(form.title).length}/32 bytes
              </span>
            </div>
            <input
              type="text"
              class={`input input-bordered w-full${fieldError("title") ? " input-error" : ""}`}
              value={form.title}
              onInput={(e) => update("title", (e.target as HTMLInputElement).value)}
              onBlur={() => setTouched((t) => ({ ...t, title: true }))}
              placeholder="Short, descriptive title"
            />
            {fieldError("title") && (
              <div class="label">
                <span class="label-text-alt text-error">{fieldError("title")}</span>
              </div>
            )}
          </label>

          {/* Price */}
          <label class="form-control w-full">
            <div class="label">
              <span class="label-text inline-flex items-center gap-1">
                Price (USD)
                <Tooltip tip="The buyer's price. Stored on-chain as USD cents and converted to ETH at the live oracle rate when someone buys." />
              </span>
              <span class="label-text-alt text-base-content/60">
                stored on-chain as cents (uint64)
              </span>
            </div>
            <label class="input input-bordered flex items-center gap-2">
              <span class="text-base-content/60">$</span>
              <input
                type="text"
                inputmode="decimal"
                class="grow"
                value={form.priceUSD}
                onInput={(e) => update("priceUSD", (e.target as HTMLInputElement).value)}
                onBlur={() => setTouched((t) => ({ ...t, priceUSD: true }))}
                placeholder="9.99"
              />
            </label>
            {fieldError("priceUSD") && (
              <div class="label">
                <span class="label-text-alt text-error">{fieldError("priceUSD")}</span>
              </div>
            )}
          </label>

          {/* Copies */}
          <label class="form-control w-full">
            <div class="label">
              <span class="label-text inline-flex items-center gap-1">
                Copies
                <Tooltip tip="How many copies this listing can sell — a fixed number or unlimited. Each buyer receives their own decryptable copy." />
              </span>
            </div>
            <select
              class="select select-bordered w-full"
              value={form.copies}
              onChange={(e) =>
                update("copies", Number((e.target as HTMLSelectElement).value) as Copies)
              }
            >
              {COPIES_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          {form.copies === 1 && (
            <label class="form-control w-full">
              <div class="label">
                <span class="label-text">Number of copies</span>
                <span class="label-text-alt text-base-content/60">
                  1..{MAX_N_COPIES.toString()}
                </span>
              </div>
              <input
                type="text"
                inputmode="numeric"
                class={`input input-bordered w-full${
                  fieldError("numCopies") ? " input-error" : ""
                }`}
                value={form.numCopies}
                onInput={(e) => update("numCopies", (e.target as HTMLInputElement).value)}
                onBlur={() => setTouched((t) => ({ ...t, numCopies: true }))}
                placeholder="100"
              />
              {fieldError("numCopies") && (
                <div class="label">
                  <span class="label-text-alt text-error">{fieldError("numCopies")}</span>
                </div>
              )}
            </label>
          )}

          {/* Release strategy */}
          <label class="form-control w-full">
            <div class="label">
              <span class="label-text inline-flex items-center gap-1">
                Release strategy
                <Tooltip tip="Controls when a buyer's copy becomes decryptable after purchase — e.g. immediately, or gated until you choose to release." />
              </span>
            </div>
            <select
              class="select select-bordered w-full"
              value={form.releaseStrategy}
              onChange={(e) =>
                update("releaseStrategy", Number((e.target as HTMLSelectElement).value) as Strategy)
              }
            >
              {STRATEGY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          {/* Public markdown */}
          <div class="form-control w-full">
            <div class="label">
              <span class="label-text">Public description (Markdown)</span>
              <span class="label-text-alt text-base-content/60">
                ships as <code>/public.md</code>
              </span>
            </div>
            <MarkdownEditor
              value={form.publicMd}
              onInput={(next) => update("publicMd", next)}
              images={form.images}
              onInsertImage={(id, dataUrl) =>
                setForm((f) => ({ ...f, images: { ...f.images, [id]: dataUrl } }))
              }
              error={fieldError("publicMd")}
              placeholder="Tell buyers what they get. Paste or drop images to embed inline."
            />
          </div>

          {/* Private file */}
          <PrivateFilePicker
            file={form.privateFile}
            onChange={(file) => {
              setForm((f) => ({ ...f, privateFile: file }));
              setTouched((t) => ({ ...t, privateFile: true }));
            }}
            error={fieldError("privateFile")}
          />

          {/* Stake input */}
          <StakeInput
            value={form.stakeEth}
            onInput={(next) => update("stakeEth", next)}
            priceCentsUSD={priceCents}
            weiPerCent={weiPerCent}
            onUseSuggestion={async () => {
              if (weiPerCent === null) return; // price not loaded yet
              // Re-quote at click time: the hook's read is mount-time and the
              // contract snapshots a FRESH Chainlink price when createListing
              // mines, so a long-open page would suggest against a stale rate.
              // Falls back to the cached value if the re-read fails — the
              // suggestion's drift headroom still covers small movements.
              const freshWeiPerCent = await readWeiPerCent(
                publicClient as unknown as PublicClient
              ).catch(() => weiPerCent);
              update(
                "stakeEth",
                // Trim trailing zeros — `formatWeiToEth` returns "0.009450000000000000".
                trimTrailingZeros(formatWeiToEth(suggestedStakeWei(priceCents, freshWeiPerCent)))
              );
            }}
            error={fieldError("stakeEth")}
          />

          <div class="flex items-center gap-3">
            <BusyButton
              type="submit"
              busy={publishing}
              disabled={submitDisabled}
              class="btn-primary"
              spinnerClass="loading-sm"
            >
              {publishing ? "Publishing…" : "Publish"}
            </BusyButton>

            <button type="button" class="btn btn-ghost" onClick={resetForm} disabled={publishing}>
              Reset
            </button>
          </div>

          <StatusPanel phase={flow.phase} />
        </form>
      </div>
    </div>
  );
}

function formatWeiToEth(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, "0");
  return `${whole.toString()}.${frac}`;
}

function trimTrailingZeros(eth: string): string {
  if (!eth.includes(".")) return eth;
  let out = eth.replace(/0+$/, "");
  if (out.endsWith(".")) out += "0";
  return out;
}
