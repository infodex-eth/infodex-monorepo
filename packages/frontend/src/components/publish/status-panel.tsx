// Single publish-flow status surface. Renders the phase-state machine
// emitted by `usePublishFlow` plus the single global error channel
// (collapses `DeriveBurnerButton`'s prior local `pressed` retention, per
// M2 carry-forward). M13 introduced `preflighting → committed`; M14
// extends with `uploading` + `uploaded` so the panel covers the whole
// flow through Arweave landing.

import type { Hex } from "viem";

import { fmtEth } from "@/lib/fmt";
import type { FundingPlan } from "@/lib/publish";
import { ErrorText } from "@/components/ui";
import { FundingSplit } from "@/components/wallet/funding-split";

export type PublishPhase =
  | { kind: "idle" }
  | { kind: "preflighting"; substep?: string }
  | { kind: "awaitingWallet"; plan: FundingPlan }
  | {
      kind: "broadcasting";
      sub: "topup" | "deploy" | "executeBatch";
      walletTxHash?: Hex;
      topUpTxHash?: Hex;
      deployProxyTxHash?: Hex;
    }
  | {
      kind: "crediting";
      expectedBalanceWinc: bigint;
      currentBalanceWinc?: bigint;
    }
  | {
      kind: "committed";
      walletTxHash: Hex;
      topUpTxHash?: Hex;
      deployProxyTxHash?: Hex;
      executeBatchTxHash: Hex;
    }
  | {
      kind: "uploading";
      which: 1 | 2 | 3 | 4;
      walletTxHash: Hex;
      topUpTxHash?: Hex;
      deployProxyTxHash?: Hex;
      executeBatchTxHash: Hex;
    }
  | {
      kind: "uploaded";
      walletTxHash: Hex;
      topUpTxHash?: Hex;
      deployProxyTxHash?: Hex;
      executeBatchTxHash: Hex;
      manifestId: string;
    }
  | { kind: "error"; message: string };

interface Props {
  phase: PublishPhase;
}

const STEPS: { kind: PublishPhase["kind"]; label: string }[] = [
  { kind: "preflighting", label: "Encrypting & signing (pre-flight)" },
  { kind: "awaitingWallet", label: "Pay-from-wallet popup" },
  { kind: "broadcasting", label: "Broadcasting commit batch" },
  { kind: "crediting", label: "Crediting Turbo balance" },
  { kind: "committed", label: "Committed on-chain" },
  { kind: "uploading", label: "Uploading Arweave data items" },
  { kind: "uploaded", label: "Live on Arweave" },
];

const UPLOAD_ITEM_LABELS: Record<1 | 2 | 3 | 4, string> = {
  1: "public.md",
  2: "private.enc",
  3: "metaEvidence.json",
  4: "manifest.json",
};

const STEP_ORDER = STEPS.map((s) => s.kind);

function indexOf(phase: PublishPhase): number {
  if (phase.kind === "idle") return -1;
  if (phase.kind === "error") return -1;
  return STEP_ORDER.indexOf(phase.kind);
}

function isTerminal(phase: PublishPhase): boolean {
  return phase.kind === "uploaded";
}

function ShortHash({ hash }: { hash: Hex }) {
  return (
    <code class="font-mono break-all text-base-content/70">
      {hash.slice(0, 10)}…{hash.slice(-8)}
    </code>
  );
}

/** One label/amount line in the funding breakdown. */
function PlanRow({ label, wei, hint }: { label: string; wei: bigint; hint?: string }) {
  return (
    <li class="flex items-baseline justify-between gap-3">
      <span>
        {label}
        {hint && <span class="text-base-content/50"> · {hint}</span>}
      </span>
      <span class="font-mono whitespace-nowrap">{fmtEth(wei)}</span>
    </li>
  );
}

/** Itemised funding plan for the single pay-from-wallet popup. Display-only:
 *  every amount is read straight from the `FundingPlan` payload (no value is
 *  recomputed here), and the visible rows sum to `plan.walletTxValue` — the
 *  proxy-deploy row shows only on the first listing, and the two Turbo rows
 *  only when a top-up is needed (`turboTopUpWei > 0`), matching how
 *  `commitListing` gates each term. */
function FundingPlanBreakdown({ plan }: { plan: FundingPlan }) {
  const topUpNeeded = plan.turboTopUpWei > 0n;
  return (
    <div class="flex flex-col gap-1">
      <ul class="flex flex-col gap-1 m-0 p-0 list-none">
        <PlanRow label="Listing stake" wei={plan.stakedWei} />
        {plan.isFirstListing && (
          <PlanRow label="Proxy-deploy gas" wei={plan.deployGasCeilingWei} hint="first listing" />
        )}
        <PlanRow label="Listing gas ceiling" wei={plan.listingGasCeilingWei} />
        {topUpNeeded && (
          <>
            <PlanRow label="Turbo top-up gas" wei={plan.topUpGasCeilingWei} />
            <PlanRow label="Turbo top-up" wei={plan.turboTopUpWei} hint="credit deficit" />
          </>
        )}
        <PlanRow label="Safety buffer" wei={plan.gasBufferWei} />
        <li class="flex items-baseline justify-between gap-3 border-t border-light pt-1 mt-1 font-semibold">
          <span>Your wallet pays</span>
          <span class="font-mono whitespace-nowrap">{fmtEth(plan.walletTxValue)}</span>
        </li>
      </ul>
      <p class="m-0 text-base-content/60 text-sm">
        Unused gas refunds to your burner.{" "}
        {topUpNeeded
          ? "The Turbo top-up is only the deficit after the credit already in your burner."
          : "Your burner already holds enough Turbo credit, so no top-up is needed."}
      </p>
    </div>
  );
}

export function StatusPanel({ phase }: Props) {
  if (phase.kind === "idle") return null;

  const activeIdx = indexOf(phase);
  const isError = phase.kind === "error";

  return (
    <div class="border border-semi-light rounded-box p-4 bg-base-200/40 flex flex-col gap-3">
      <ul class="flex flex-col gap-1 text-sm">
        {STEPS.map((step, i) => {
          const isActive = i === activeIdx;
          const isDone = activeIdx > i || isTerminal(phase);
          return (
            <li class="flex items-center gap-2" key={step.kind}>
              {isDone ? (
                <span aria-hidden="true" class="text-success">
                  ✓
                </span>
              ) : isActive ? (
                <span class="loading loading-spinner loading-xs" />
              ) : (
                <span aria-hidden="true" class="text-base-content/30">
                  ○
                </span>
              )}
              <span class={isActive ? "font-semibold" : ""}>{step.label}</span>
            </li>
          );
        })}
      </ul>

      {phase.kind === "preflighting" && (
        <div class="text-sm">
          <p class="m-0">
            Loading FHE & Turbo SDKs (≈ 6 MB on first publish, then cached) and signing the four
            ANS-104 data items. This takes a few seconds.
          </p>
          {phase.substep && <p class="m-0 text-base-content/70 text-sm mt-1">{phase.substep}</p>}
        </div>
      )}

      {phase.kind === "awaitingWallet" && (
        <div class="text-sm flex flex-col gap-3">
          <p class="m-0">
            Approve the single pay-from-wallet transaction in your wallet. It funds the burner's
            gas, the Turbo top-up (if needed), and the listing stake in one go — no further prompts.
          </p>
          <FundingPlanBreakdown plan={phase.plan} />
          <FundingSplit />
        </div>
      )}

      {phase.kind === "broadcasting" && (
        <div class="text-sm flex flex-col gap-1">
          <p class="m-0">
            Burner is broadcasting on-chain transactions silently. No further wallet prompts.
          </p>
          {phase.walletTxHash && (
            <div>
              Wallet tx <ShortHash hash={phase.walletTxHash} />
            </div>
          )}
          {phase.topUpTxHash && (
            <div>
              Turbo top-up <ShortHash hash={phase.topUpTxHash} />
            </div>
          )}
          {phase.deployProxyTxHash && (
            <div>
              Deploy proxy <ShortHash hash={phase.deployProxyTxHash} />
            </div>
          )}
        </div>
      )}

      {phase.kind === "crediting" && (
        <div class="text-sm">
          <p class="m-0">
            Crediting Turbo balance. Turbo's Payment Service waits for ≥ 5 confirmations (Sepolia ≈
            60–90 s) and then a few seconds to update the balance.
          </p>
          <p class="m-0 text-sm text-base-content/70 mt-1">
            Target balance: {phase.expectedBalanceWinc.toString()} winc
            {phase.currentBalanceWinc !== undefined &&
              ` · current: ${phase.currentBalanceWinc.toString()} winc`}
          </p>
        </div>
      )}

      {phase.kind === "committed" && (
        <div class="alert text-sm flex flex-col items-start gap-1">
          <strong>Listing committed on-chain.</strong>
          <div>
            Wallet tx <ShortHash hash={phase.walletTxHash} />
          </div>
          {phase.topUpTxHash && (
            <div>
              Turbo top-up <ShortHash hash={phase.topUpTxHash} />
            </div>
          )}
          {phase.deployProxyTxHash && (
            <div>
              Deploy proxy <ShortHash hash={phase.deployProxyTxHash} />
            </div>
          )}
          <div>
            createListing <ShortHash hash={phase.executeBatchTxHash} />
          </div>
          <small class="text-base-content/70">Starting Arweave uploads…</small>
        </div>
      )}

      {phase.kind === "uploading" && (
        <div class="text-sm flex flex-col gap-1">
          <p class="m-0">
            Uploading <strong>{phase.which}/4</strong> — {UPLOAD_ITEM_LABELS[phase.which]}. Burner
            signs and pays from its own Turbo balance; no wallet prompts.
          </p>
        </div>
      )}

      {phase.kind === "uploaded" && (
        <div class="alert alert-success text-sm flex flex-col items-start gap-2">
          <strong>Listing published.</strong>
          <div>
            View metaEvidence at{" "}
            <a
              class="link"
              href={`https://turbo-gateway.com/${phase.manifestId}`}
              target="_blank"
              rel="noreferrer"
            >
              turbo-gateway.com/{phase.manifestId.slice(0, 8)}…{phase.manifestId.slice(-6)}
            </a>
          </div>
          <div>
            Wallet tx <ShortHash hash={phase.walletTxHash} />
          </div>
          {phase.topUpTxHash && (
            <div>
              Turbo top-up <ShortHash hash={phase.topUpTxHash} />
            </div>
          )}
          {phase.deployProxyTxHash && (
            <div>
              Deploy proxy <ShortHash hash={phase.deployProxyTxHash} />
            </div>
          )}
          <div>
            createListing <ShortHash hash={phase.executeBatchTxHash} />
          </div>
        </div>
      )}

      {isError && (
        <div class="alert alert-error">
          <span class="wrap-break-words text-sm">
            <ErrorText message={phase.message} />
          </span>
        </div>
      )}
    </div>
  );
}
