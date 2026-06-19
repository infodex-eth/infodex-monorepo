// Compact ETH formatting — re-export shim (M23.4).
//
// `fmtEth`/`trimEth` now live in `./fmt` alongside the other display helpers
// (`formatPriceUSD`, `errMessage`). This shim keeps every existing
// `@/lib/format-eth` import resolving unchanged (e.g. `components/listing-card.tsx`,
// `listings/buy-panel.tsx`, `pages/listing-detail.tsx`). New code should import
// these from `@/lib/fmt` directly.

export { fmtEth, trimEth } from "./fmt";
