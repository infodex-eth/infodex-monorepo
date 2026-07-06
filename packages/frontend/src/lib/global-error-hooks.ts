// Global error surfacing (console-only — no toast infra exists). The render
// boundary (`AppErrorBoundary`) handles in-tree throws; these listeners cover
// what it can't see: uncaught async faults and unhandled promise rejections,
// which previously vanished without a trace when a page died.

let installed = false;

/** Idempotent — called once from `main.tsx` before `render`. */
export function installGlobalErrorHooks(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("error", (e) => {
    console.error("[global] uncaught error:", e.error ?? e.message);
  });
  window.addEventListener("unhandledrejection", (e) => {
    console.error("[global] unhandled rejection:", e.reason);
  });
}
