// "Open in <wallet>" deep links — re-open the current dapp URL inside a mobile
// wallet's in-app browser, where `window.ethereum` is injected (no API key, no
// relay). Used by the connect modal on a normal mobile browser, where there is
// no injected provider.
//
// Formats verified against each wallet's official deep-link docs (2025-2026):
//  - MetaMask:  https://link.metamask.io/dapp/<url-without-scheme>            (path segment, raw)
//  - Coinbase:  https://go.cb-w.com/dapp?cb_url=<encoded>                     (query param, encoded)
//  - Trust:     https://link.trustwallet.com/open_url?coin_id=60&url=<encoded> (iOS + Android)
//  - Phantom:   https://phantom.app/ul/browse/<encoded>?ref=<encoded>         (both params required)
//
// Rainbow and Rabby have NO documented "open external URL" deep link, so they
// are intentionally absent — there is no reliable button to build for them.
// Brave isn't a deep-link target (it's a full browser whose built-in wallet
// injects window.ethereum) — users just open the site in Brave.
//
// IMPORTANT: these universal links only hand off to the wallet app on a real
// user TAP of an <a>/button. A JS redirect (`location.href = ...`) is ignored by
// iOS, so render them as anchors.

export type WalletDeepLink = {
  name: string;
  icon: string;
  /** Build the deep link that opens `dappUrl` in this wallet's in-app browser. */
  href: (dappUrl: string) => string;
  /** Optional caveat shown under the button (e.g. platform limitation). */
  note?: string;
};

/** Strip the URL scheme — MetaMask appends the target as a raw path segment. */
function stripScheme(url: string): string {
  return url.replace(/^https?:\/\//i, "");
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

export const WALLET_DEEP_LINKS: WalletDeepLink[] = [
  {
    name: "MetaMask",
    icon: "🦊",
    // Scheme stripped, appended as a raw path segment. The path survives; a
    // query string on the dapp URL is the one part not guaranteed to.
    href: (url) => `https://link.metamask.io/dapp/${stripScheme(url)}`,
  },
  {
    name: "Coinbase Wallet",
    icon: "🔵",
    // Percent-encoded query param — safe for the full URL incl. path + query.
    href: (url) => `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(url)}`,
  },
  {
    name: "Trust Wallet",
    icon: "🛡️",
    href: (url) =>
      `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(url)}`,
  },
  {
    name: "Phantom",
    icon: "👻",
    // Encoded path segment; `ref` is required — use the dapp origin.
    href: (url) =>
      `https://phantom.app/ul/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(
        originOf(url),
      )}`,
  },
];

/** The current page URL to hand to a wallet's in-app browser. */
export function currentDappUrl(): string {
  return typeof window !== "undefined" ? window.location.href : "";
}
