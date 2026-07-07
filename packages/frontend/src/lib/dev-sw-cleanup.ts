/**
 * Dev-only recovery from stray service workers.
 *
 * This app never registers a service worker, but the dev origin
 * (`https://<magicdns>.ts.net` via `reverse-proxy serve`) is shared by every dev
 * server ever fronted on this machine. A SW registered by a *different*
 * project outlives it (registrations are per-origin) and keeps intercepting
 * soft-reload navigations, serving its stale cached HTML — which lacks our
 * `#app` mount node and crashes Preact's `render()`.
 *
 * Guarded by `import.meta.env.DEV` so production builds compile this out
 * entirely: gateway origins (eth.limo, Arweave) may run SWs we don't own.
 */
export function cleanupStaleServiceWorkers(): void {
  if (!import.meta.env.DEV || !("serviceWorker" in navigator)) return;
  (async () => {
    const RELOAD_FLAG = "dev-sw-cleanup-reloaded";
    const regs = await navigator.serviceWorker.getRegistrations();
    if (regs.length === 0) {
      sessionStorage.removeItem(RELOAD_FLAG); // healthy load — re-arm the one-shot
      return;
    }
    await Promise.all(regs.map((reg) => reg.unregister()));
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
    console.warn(
      `[dev] unregistered ${regs.length} stale service worker(s) on this origin:`,
      regs.map((reg) => reg.scope)
    );
    // A controlled page may BE the stray SW's stale HTML snapshot — reload
    // once (session-flagged, so no loop) to fetch the real app from Vite.
    if (navigator.serviceWorker.controller && !sessionStorage.getItem(RELOAD_FLAG)) {
      sessionStorage.setItem(RELOAD_FLAG, "1");
      location.reload();
    }
  })().catch((err) => console.warn("[dev] service worker cleanup failed:", err));
}
