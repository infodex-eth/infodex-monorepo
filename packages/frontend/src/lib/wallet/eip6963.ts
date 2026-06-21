// EIP-6963 multi-injected-provider discovery.
//
// When more than one wallet extension is installed (e.g. Brave + MetaMask) they
// all fight over the single `window.ethereum` global and the last writer wins
// (Brave claims it aggressively), so reading `window.ethereum` can't honor which
// wallet the user actually clicked. EIP-6963 sidesteps the global entirely: each
// wallet announces a stable `rdns` + its own EIP-1193 provider object, and we
// connect through THAT exact provider. See https://eips.ethereum.org/EIPS/eip-6963.
//
// NOTE: this does NOT silence MetaMask's startup warning "Cannot assign to read
// only property 'ethereum'". That is logged by the MetaMask extension itself when
// Brave has already locked the global as read-only; it fires before our code runs
// and is benign. We simply no longer depend on that contested global.

import { useSyncExternalStore } from "preact/compat";

// Module-level store, deduped by `rdns`. We start listening and request
// announcements at import time so providers are present before React mounts —
// wallets answer `eip6963:requestProvider` synchronously.
let details: EIP6963ProviderDetail[] = [];
const listeners = new Set<() => void>();

function onAnnounce(event: EIP6963AnnounceProviderEvent) {
  const detail = event.detail;
  // A wallet may announce more than once (e.g. we re-request on each subscribe).
  if (details.some((d) => d.info.rdns === detail.info.rdns)) return;
  details = [...details, detail]; // new array reference → useSyncExternalStore re-renders
  for (const l of listeners) l();
}

function requestProviders() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

if (typeof window !== "undefined") {
  window.addEventListener(
    "eip6963:announceProvider",
    onAnnounce as EventListener,
  );
  requestProviders();
}

/** Current snapshot of announced providers (stable reference until one changes). */
export function getProviders(): EIP6963ProviderDetail[] {
  return details;
}

/** Resolve a previously-selected wallet by its `rdns` (for auto-reconnect). */
export function getProviderByRdns(
  rdns: string,
): EIP6963ProviderDetail | undefined {
  return details.find((d) => d.info.rdns === rdns);
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  // Re-request on each new subscriber in case a wallet injected late.
  requestProviders();
  return () => {
    listeners.delete(cb);
  };
}

/** Reactive list of injected wallets for the connect modal / wallet provider. */
export function useInjectedProviders(): EIP6963ProviderDetail[] {
  return useSyncExternalStore(subscribe, getProviders);
}
