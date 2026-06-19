import type { UploadPhase } from "@/lib/publish";

// Shared upload-phase → label map (M23.4). Accepts `UploadPhase | null` (the
// pending-uploads banner's superset signature) so both the banner and the
// my-listings re-list/finish paths share one definition. `fallback` preserves
// each caller's original default copy — the banner passed "Resuming…", the
// my-listings copy passed (and still defaults to) "Uploading…" — so the merge
// introduces no behavioural change.
export function uploadPhaseLabel(phase: UploadPhase | null, fallback = "Uploading…"): string {
  switch (phase?.kind) {
    case "checkingBalance":
      return "Checking Turbo balance…";
    case "submittingFundTx":
    case "rebroadcastingTopUp":
    case "buildingFreshTopUp":
      return "Funding upload…";
    case "creditingWait":
      return "Waiting for Turbo credit…";
    case "uploading":
      return `Uploading ${phase.which}/4…`;
    default:
      return fallback;
  }
}
