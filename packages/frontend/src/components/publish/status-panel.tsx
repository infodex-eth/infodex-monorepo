// Single publish-flow status surface. Renders the phase-state machine
// emitted by `usePublishFlow` plus the single global error channel
// (collapses `DeriveBurnerButton`'s prior local `pressed` retention, per
// M2 carry-forward). M13 introduced `preflighting → committed`; M14
// extends with `uploading` + `uploaded` so the panel covers the whole
// flow through Arweave landing.

import type { Hex } from "viem";

export type PublishPhase =
  | { kind: "idle" }
  | { kind: "preflighting"; substep?: string }
  | { kind: "awaitingWallet" }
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

export function StatusPanel({ phase }: Props) {
  if (phase.kind === "idle") return null;

  const activeIdx = indexOf(phase);
  const isError = phase.kind === "error";

  return (
    <div class="border border-base-300 rounded-box p-4 bg-base-200/40 flex flex-col gap-3">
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
        <p class="text-sm m-0">
          Approve the single pay-from-wallet transaction in your wallet. This funds the burner's
          gas, the Turbo top-up (if needed), and the listing stake in one go.
        </p>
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
          <span class="wrap-break-words text-sm">{phase.message}</span>
        </div>
      )}
    </div>
  );
}
