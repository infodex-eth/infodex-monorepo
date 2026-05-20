import { useMemo, useState } from "preact/hooks";
import {
  type ContractFunctionArgs,
  type Abi,
  type Hex,
  type TransactionReceipt,
  getAbiItem,
  stringToHex,
  parseEther,
  isHex,
  size as hexSize,
} from "viem";
import { FHEListingsGate } from "@/contracts";
import { useWallet } from "../providers/viem-wallet-provider";
import { useChain } from "../providers/chain-provider";
import { useViem } from "../providers/viem-provider";
import { featuresFor } from "@/lib/chain-config";
import { BurnerGate } from "../publish/burner-gate";

export type CreateListingTuple = ContractFunctionArgs<
  typeof FHEListingsGate.abi,
  "payable",
  "createListing"
>;

// Extract the ABI inputs array directly in TypeScript to get the names
type GetInputs<TAbi extends Abi, TFuncName extends string> = TAbi[number] extends infer Item
  ? Item extends { type: "function"; name: TFuncName; inputs: infer Inputs extends readonly any[] }
    ? Inputs
    : never
  : never;

type Inputs = GetInputs<typeof FHEListingsGate.abi, "createListing">;

// FUSE them together: Map the ABI Names to the Tuple Types by their exact index!
export type CreateListingInputObj = {
  [Index in keyof Inputs as Inputs[Index] extends { name: infer Name extends string }
    ? Name
    : never]: Index extends keyof CreateListingTuple ? CreateListingTuple[Index] : never;
};

// Runtime auto-adapting mapper from a {name -> value} object to the
// positional tuple viem expects.
export function formatCreateListingArgs(inputObj: CreateListingInputObj): CreateListingTuple {
  const abiItem = getAbiItem({
    abi: FHEListingsGate.abi,
    name: "createListing",
  });

  const argsArray = abiItem.inputs.map(
    (input) => inputObj[input.name as keyof CreateListingInputObj]
  );

  return argsArray as unknown as CreateListingTuple;
}

// --- Enums from FHEListingsGate.sol ----------------------------------------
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

// uint64 max
const UINT64_MAX = (1n << 64n) - 1n;

// --- Form state -------------------------------------------------------------

type FormState = {
  title: string;
  priceUSD: string; // dollars, may include a decimal part for cents
  copies: 0 | 1 | 2;
  numCopies: string;
  releaseStrategy: 0 | 1 | 2;
  inputKeyCt: string; // 0x-prefixed 32 bytes
  inputProof: string; // 0x-prefixed bytes
  iv: string; // 0x-prefixed 12 bytes (M4 stopgap — replaced by real per-listing IV in M13)
  manifestId: string; // 0x-prefixed 32 bytes (Phase 1 stopgap — replaced by real per-listing manifestId in M13)
  metaEvidenceURI: string;
  stakeEth: string; // optional msg.value in ETH
};

const INITIAL_FORM: FormState = {
  title: "",
  priceUSD: "",
  copies: 0,
  numCopies: "",
  releaseStrategy: 1,
  // 32-byte zero ciphertext placeholder: easy to spot and lets the contract's
  // simulate path run on chains where the FHE precompile isn't validating.
  inputKeyCt: `0x${"00".repeat(32)}`,
  inputProof: "0x",
  // M4 stopgap: a placeholder 12-byte all-zero IV keeps `pnpm build` green
  // after the ABI change introduced an `iv` parameter to `createListing`.
  // M13 replaces this with a real per-listing IV generated alongside the
  // AES key (see `LISTING_FLOW_ROADMAP.md`).
  iv: `0x${"00".repeat(12)}`,
  // Phase 1 stopgap: `createListing` rejects bytes32(0), so default to a
  // sentinel non-zero value. M11/M13 replaces this with the real Arweave
  // ANS-104 manifest data-item signature hash (see
  // `LISTING_FLOW_SECURITY_REMEDIATION.md` finding #3).
  manifestId: `0x${"00".repeat(31)}01`,
  metaEvidenceURI: "",
  stakeEth: "",
};

type FormErrors = Partial<Record<keyof FormState, string>>;

type ValidatedArgs = {
  args: CreateListingInputObj;
  value: bigint;
};

function validate(form: FormState): { errors: FormErrors; parsed?: ValidatedArgs } {
  const errors: FormErrors = {};

  // --- title ---
  let titleHex: Hex | undefined;
  const titleBytes = new TextEncoder().encode(form.title);
  if (form.title.trim().length === 0) {
    errors.title = "Title is required";
  } else if (titleBytes.length > 32) {
    errors.title = `Title is too long (${titleBytes.length} bytes; max 32)`;
  } else {
    titleHex = stringToHex(form.title, { size: 32 });
  }

  // --- priceUSD ---
  let priceCentsUSD: bigint | undefined;
  const priceTrim = form.priceUSD.trim();
  if (priceTrim.length === 0) {
    errors.priceUSD = "Price is required";
  } else if (!/^\d+(\.\d{1,2})?$/.test(priceTrim)) {
    errors.priceUSD = "Use a non-negative number with up to 2 decimal places (e.g. 9.99)";
  } else {
    const [dollarsStr, centsRaw = ""] = priceTrim.split(".");
    const centsStr = (centsRaw + "00").slice(0, 2);
    try {
      const cents = BigInt(dollarsStr) * 100n + BigInt(centsStr);
      if (cents > UINT64_MAX) {
        errors.priceUSD = "Price overflows uint64";
      } else {
        priceCentsUSD = cents;
      }
    } catch {
      errors.priceUSD = "Invalid price";
    }
  }

  // --- copies / numCopies ---
  let numCopies: bigint | undefined;
  if (form.copies === 1) {
    const ncTrim = form.numCopies.trim();
    if (!/^\d+$/.test(ncTrim)) {
      errors.numCopies = "Enter a positive integer";
    } else {
      try {
        const n = BigInt(ncTrim);
        if (n === 0n) {
          errors.numCopies = "Must be at least 1";
        } else if (n > MAX_N_COPIES) {
          errors.numCopies = `Max ${MAX_N_COPIES.toString()} copies`;
        } else {
          numCopies = n;
        }
      } catch {
        errors.numCopies = "Invalid number";
      }
    }
  } else {
    // Solidity normalizes numCopies to 1 (One) or 0 (Infinite). Either value
    // is safe to send for these categories; the contract overwrites it.
    numCopies = 0n;
  }

  // --- inputKeyCt: must be a 0x-prefixed 32-byte hex string ---
  let inputKeyCt: Hex | undefined;
  const keyTrim = form.inputKeyCt.trim();
  if (!isHex(keyTrim)) {
    errors.inputKeyCt = "Must be a 0x-prefixed hex string";
  } else if (hexSize(keyTrim) !== 32) {
    errors.inputKeyCt = `Must be exactly 32 bytes (got ${hexSize(keyTrim)})`;
  } else {
    inputKeyCt = keyTrim;
  }

  // --- inputProof: 0x-prefixed bytes (any length, including empty 0x) ---
  let inputProof: Hex | undefined;
  const proofTrim = form.inputProof.trim() || "0x";
  if (!isHex(proofTrim)) {
    errors.inputProof = "Must be a 0x-prefixed hex string";
  } else {
    inputProof = proofTrim;
  }

  // --- iv: 0x-prefixed 12-byte hex (M4 stopgap, real generator in M13) ---
  let iv: Hex | undefined;
  const ivTrim = form.iv.trim();
  if (!isHex(ivTrim)) {
    errors.iv = "Must be a 0x-prefixed hex string";
  } else if (hexSize(ivTrim) !== 12) {
    errors.iv = `Must be exactly 12 bytes (got ${hexSize(ivTrim)})`;
  } else {
    iv = ivTrim;
  }

  // --- manifestId: 0x-prefixed 32-byte hex, must be non-zero (Phase 1 stopgap) ---
  let manifestId: Hex | undefined;
  const manifestTrim = form.manifestId.trim();
  if (!isHex(manifestTrim)) {
    errors.manifestId = "Must be a 0x-prefixed hex string";
  } else if (hexSize(manifestTrim) !== 32) {
    errors.manifestId = `Must be exactly 32 bytes (got ${hexSize(manifestTrim)})`;
  } else if (/^0x0+$/.test(manifestTrim)) {
    errors.manifestId = "Cannot be the zero hash (contract rejects bytes32(0))";
  } else {
    manifestId = manifestTrim;
  }

  // --- metaEvidenceURI ---
  let metaEvidenceURI: string | undefined;
  const metaTrim = form.metaEvidenceURI.trim();
  if (metaTrim.length === 0) {
    errors.metaEvidenceURI = "Metadata URI is required (e.g. ar://... or ipfs://...)";
  } else {
    metaEvidenceURI = metaTrim;
  }

  // --- stake (msg.value) ---
  let value: bigint = 0n;
  const stakeTrim = form.stakeEth.trim();
  if (stakeTrim.length > 0) {
    if (!/^\d+(\.\d+)?$/.test(stakeTrim)) {
      errors.stakeEth = "Use a non-negative ETH amount (e.g. 0.05)";
    } else {
      try {
        value = parseEther(stakeTrim as `${number}`);
      } catch {
        errors.stakeEth = "Invalid ETH amount";
      }
    }
  }

  if (Object.keys(errors).length > 0) return { errors };

  // The literal type built here is structurally the right shape, but
  // `CreateListingInputObj` carries a wide index signature (it's derived by
  // remapping `keyof readonly Tuple`, which includes array prototype keys),
  // so TypeScript rejects the direct assignment. The runtime mapper
  // (`formatCreateListingArgs`) only reads the ABI-named fields, so casting
  // through unknown is safe here.
  const argsObj = {
    title: titleHex!,
    priceCentsUSD: priceCentsUSD!,
    copies: form.copies,
    releaseStrategy: form.releaseStrategy,
    numCopies: numCopies!,
    inputKeyCt: inputKeyCt!,
    inputProof: inputProof!,
    iv: iv!,
    manifestId: manifestId!,
    metaEvidenceURI: metaEvidenceURI!,
  } as unknown as CreateListingInputObj;

  return {
    errors,
    parsed: {
      args: argsObj,
      value,
    },
  };
}

// --- Component --------------------------------------------------------------

type SubmitStatus =
  | { kind: "idle" }
  | { kind: "submitting"; phase: "simulating" | "signing" | "mining"; hash?: Hex }
  | { kind: "success"; hash: Hex; receipt: TransactionReceipt }
  | { kind: "error"; message: string };

export default function PublishPage() {
  const { chain } = useChain();
  const client = useViem();
  const { wallet, isConnected, address } = useWallet();
  const features = featuresFor(chain.id);

  const [form, setForm] = useState<FormState>(INITIAL_FORM);
  const [touched, setTouched] = useState<Partial<Record<keyof FormState, boolean>>>({});
  const [status, setStatus] = useState<SubmitStatus>({ kind: "idle" });

  const { errors, parsed } = useMemo(() => validate(form), [form]);

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
    setTouched((t) => ({ ...t, [key]: true }));
  }

  function fieldError(key: keyof FormState): string | undefined {
    return touched[key] ? errors[key] : undefined;
  }

  async function submit(e: Event) {
    e.preventDefault();
    // Mark everything touched so any remaining errors surface.
    setTouched({
      title: true,
      priceUSD: true,
      copies: true,
      numCopies: true,
      releaseStrategy: true,
      inputKeyCt: true,
      inputProof: true,
      iv: true,
      manifestId: true,
      metaEvidenceURI: true,
      stakeEth: true,
    });
    if (!parsed || !wallet) return;

    try {
      setStatus({ kind: "submitting", phase: "simulating" });
      const { request } = await client.simulateContract({
        address: FHEListingsGate.address,
        chain,
        abi: FHEListingsGate.abi,
        functionName: "createListing",
        account: address,
        args: formatCreateListingArgs(parsed.args),
        value: parsed.value,
      });

      setStatus({ kind: "submitting", phase: "signing" });
      const hash = await wallet.writeContract(request);

      setStatus({ kind: "submitting", phase: "mining", hash });
      const receipt = await client.waitForTransactionReceipt({ hash });
      setStatus({ kind: "success", hash, receipt });
    } catch (err: any) {
      // viem wraps errors; prefer the short message when present.
      const message = err?.shortMessage || err?.message || String(err);
      setStatus({ kind: "error", message });
    }
  }

  const submitDisabled =
    status.kind === "submitting" || Object.keys(errors).length > 0 || !isConnected;

  return (
    <div class="max-w-2xl">
      <h3>Publish a listing</h3>

      {!isConnected ? (
        <p>Connect wallet to publish listings.</p>
      ) : (
        <>
          {!features.fheWritesEnabled && (
            <div class="alert alert-warning mb-4">
              <span>
                FHE writes are only wired up on Sepolia. On {features.label}, the simulation / send
                will likely revert because the FHE precompile isn't producing real ciphertexts here.
                Switch the chain selector to <strong>Sepolia (Testnet)</strong> for end-to-end
                testing.
              </span>
            </div>
          )}

          {/* M2 placeholder — surfaces "Derive burner" CTA on the publish
              page. M13 promotes this into a real overlay that disables
              the form below until a burner is cached. */}
          <BurnerGate />

          <form onSubmit={submit} class="flex flex-col gap-4" novalidate>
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
                <span class="label-text">Price (USD)</span>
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

            {/* Copies category */}
            <label class="form-control w-full">
              <div class="label">
                <span class="label-text">Copies</span>
              </div>
              <select
                class="select select-bordered w-full"
                value={form.copies}
                onChange={(e) =>
                  update(
                    "copies",
                    Number((e.target as HTMLSelectElement).value) as FormState["copies"]
                  )
                }
              >
                {COPIES_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            {/* numCopies (only relevant when copies === N) */}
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
                <span class="label-text">Release strategy</span>
              </div>
              <select
                class="select select-bordered w-full"
                value={form.releaseStrategy}
                onChange={(e) =>
                  update(
                    "releaseStrategy",
                    Number((e.target as HTMLSelectElement).value) as FormState["releaseStrategy"]
                  )
                }
              >
                {STRATEGY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            {/* metaEvidenceURI */}
            <label class="form-control w-full">
              <div class="label">
                <span class="label-text">Metadata URI</span>
                <span class="label-text-alt text-base-content/60">e.g. ar://... or ipfs://...</span>
              </div>
              <input
                type="text"
                class={`input input-bordered w-full${
                  fieldError("metaEvidenceURI") ? " input-error" : ""
                }`}
                value={form.metaEvidenceURI}
                onInput={(e) => update("metaEvidenceURI", (e.target as HTMLInputElement).value)}
                onBlur={() => setTouched((t) => ({ ...t, metaEvidenceURI: true }))}
                placeholder="ar://<tx-id>"
              />
              {fieldError("metaEvidenceURI") && (
                <div class="label">
                  <span class="label-text-alt text-error">{fieldError("metaEvidenceURI")}</span>
                </div>
              )}
            </label>

            {/* Optional ETH stake (msg.value) */}
            <label class="form-control w-full">
              <div class="label">
                <span class="label-text">Stake (ETH, optional)</span>
                <span class="label-text-alt text-base-content/60">
                  sent as msg.value; tops up your publisher stake
                </span>
              </div>
              <label class="input input-bordered flex items-center gap-2">
                <input
                  type="text"
                  inputmode="decimal"
                  class="grow"
                  value={form.stakeEth}
                  onInput={(e) => update("stakeEth", (e.target as HTMLInputElement).value)}
                  onBlur={() => setTouched((t) => ({ ...t, stakeEth: true }))}
                  placeholder="0"
                />
                <span class="text-base-content/60">ETH</span>
              </label>
              {fieldError("stakeEth") && (
                <div class="label">
                  <span class="label-text-alt text-error">{fieldError("stakeEth")}</span>
                </div>
              )}
            </label>

            {/* Advanced: FHE inputs (raw) */}
            <details class="collapse collapse-arrow border border-base-300 rounded-box">
              <summary class="collapse-title text-sm font-semibold">
                Advanced: FHE ciphertext &amp; proof (raw hex)
              </summary>
              <div class="collapse-content flex flex-col gap-3">
                <p class="text-sm text-base-content/70">
                  Browser-side FHE encryption isn't integrated in this frontend yet. Paste a
                  pre-encrypted <code>externalEuint128</code> (32-byte hex) and its{" "}
                  <code>inputProof</code> here, or leave the defaults to test on a chain that
                  doesn't enforce the proof.
                </p>

                <label class="form-control w-full">
                  <div class="label">
                    <span class="label-text">inputKeyCt (bytes32)</span>
                  </div>
                  <input
                    type="text"
                    spellcheck={false}
                    class={`input input-bordered w-full font-mono text-xs${
                      fieldError("inputKeyCt") ? " input-error" : ""
                    }`}
                    value={form.inputKeyCt}
                    onInput={(e) => update("inputKeyCt", (e.target as HTMLInputElement).value)}
                    onBlur={() => setTouched((t) => ({ ...t, inputKeyCt: true }))}
                  />
                  {fieldError("inputKeyCt") && (
                    <div class="label">
                      <span class="label-text-alt text-error">{fieldError("inputKeyCt")}</span>
                    </div>
                  )}
                </label>

                <label class="form-control w-full">
                  <div class="label">
                    <span class="label-text">inputProof (bytes)</span>
                  </div>
                  <textarea
                    spellcheck={false}
                    class={`textarea textarea-bordered w-full font-mono text-xs${
                      fieldError("inputProof") ? " textarea-error" : ""
                    }`}
                    rows={3}
                    value={form.inputProof}
                    onInput={(e) => update("inputProof", (e.target as HTMLTextAreaElement).value)}
                    onBlur={() => setTouched((t) => ({ ...t, inputProof: true }))}
                  />
                  {fieldError("inputProof") && (
                    <div class="label">
                      <span class="label-text-alt text-error">{fieldError("inputProof")}</span>
                    </div>
                  )}
                </label>

                <label class="form-control w-full">
                  <div class="label">
                    <span class="label-text">iv (bytes12)</span>
                    <span class="label-text-alt text-base-content/60">
                      M4 stopgap — real per-listing IV lands in M13
                    </span>
                  </div>
                  <input
                    type="text"
                    spellcheck={false}
                    class={`input input-bordered w-full font-mono text-xs${
                      fieldError("iv") ? " input-error" : ""
                    }`}
                    value={form.iv}
                    onInput={(e) => update("iv", (e.target as HTMLInputElement).value)}
                    onBlur={() => setTouched((t) => ({ ...t, iv: true }))}
                  />
                  {fieldError("iv") && (
                    <div class="label">
                      <span class="label-text-alt text-error">{fieldError("iv")}</span>
                    </div>
                  )}
                </label>

                <label class="form-control w-full">
                  <div class="label">
                    <span class="label-text">manifestId (bytes32)</span>
                    <span class="label-text-alt text-base-content/60">
                      Phase 1 stopgap — real ANS-104 manifest hash lands in M11
                    </span>
                  </div>
                  <input
                    type="text"
                    spellcheck={false}
                    class={`input input-bordered w-full font-mono text-xs${
                      fieldError("manifestId") ? " input-error" : ""
                    }`}
                    value={form.manifestId}
                    onInput={(e) => update("manifestId", (e.target as HTMLInputElement).value)}
                    onBlur={() => setTouched((t) => ({ ...t, manifestId: true }))}
                  />
                  {fieldError("manifestId") && (
                    <div class="label">
                      <span class="label-text-alt text-error">{fieldError("manifestId")}</span>
                    </div>
                  )}
                </label>
              </div>
            </details>

            {/* Submit */}
            <div class="flex items-center gap-3">
              <button type="submit" class="btn btn-primary" disabled={submitDisabled}>
                {status.kind === "submitting" ? (
                  <>
                    <span class="loading loading-spinner loading-sm" />
                    {status.phase === "simulating" && "Simulating..."}
                    {status.phase === "signing" && "Waiting for wallet..."}
                    {status.phase === "mining" && "Mining..."}
                  </>
                ) : (
                  "Publish"
                )}
              </button>

              <button
                type="button"
                class="btn btn-ghost"
                onClick={() => {
                  setForm(INITIAL_FORM);
                  setTouched({});
                  setStatus({ kind: "idle" });
                }}
                disabled={status.kind === "submitting"}
              >
                Reset
              </button>
            </div>

            {/* Status messages */}
            {status.kind === "error" && (
              <div class="alert alert-error">
                <span class="break-words">{status.message}</span>
              </div>
            )}
            {status.kind === "success" && (
              <div class="alert alert-success">
                <span>
                  Listing published in block {status.receipt.blockNumber.toString()}.
                  <br />
                  <span class="font-mono text-xs break-all">{status.hash}</span>
                </span>
              </div>
            )}
          </form>
        </>
      )}
    </div>
  );
}
