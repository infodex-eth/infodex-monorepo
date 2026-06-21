// Lightweight environment detection for the connect flow.
//
// On a phone there is no injected `window.ethereum` in a normal browser
// (Safari/Chrome) — wallets only inject inside their OWN in-app browser. So when
// we're on mobile with no injected provider, the connect modal offers "Open in
// <wallet>" deep links (see `wallet-links.ts`) that re-open this dapp inside a
// wallet's in-app browser, where `window.ethereum` IS injected — and, since the
// buffered-upload fix, Turbo uploads work there too. These helpers decide when
// to show that affordance.

/** Heuristic: is this a phone / tablet? Deep links into wallet apps only make
 *  sense on mobile (there's an app to open); on desktop we point users at a
 *  browser extension instead. NOTE: iPadOS 13+ Safari reports a desktop
 *  ("Macintosh") UA by default, so an iPad can read as non-mobile — acceptable,
 *  since the deep-link affordance is a convenience, not the only path. */
export function isMobile(ua: string = navigator.userAgent): boolean {
  return /(Android|iPhone|iPad|iPod|Mobile)/i.test(ua);
}

/** Heuristic: are we inside an embedded in-app browser (a wallet / social-app
 *  WebView) rather than a full browser? When true, an injected provider is
 *  normally already present, so the "open in wallet" deep links are unnecessary.
 *  Used only for messaging/affordance decisions, so erring toward detection is
 *  fine. */
export function isInAppBrowser(ua: string = navigator.userAgent): boolean {
  return /(MetaMask|Trust|CoinbaseWallet|Rainbow|Rabby|imToken|TokenPocket|Phantom|FBAN|FBAV|Instagram|Line\/)/i.test(
    ua
  );
}
