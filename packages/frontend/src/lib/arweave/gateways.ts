// Arweave content gateways, in fetch-preference order.
//
// `arweave.net` is the canonical, vendor-neutral permanent-storage gateway
// and stays first — it's also the host committed on-chain as
// `Listing.metaEvidenceURI`. The catch: arweave.net takes a couple of
// minutes to propagate a freshly-uploaded data item, so a just-published
// listing 404s there. `turbo-gateway.com` (ardrive's Turbo gateway) serves
// Turbo uploads instantly, so it's the fallback: on a 404 / network error /
// timeout against arweave.net we retry on turbo-gateway.com.
//
// Gateways are NOT chain-specific — the base64url manifest id resolves the
// same on every network — so this lives here rather than in
// `chain-config.ts`'s `featuresFor(chainId)`.

export const ARWEAVE_GATEWAYS = ["https://arweave.net", "https://turbo-gateway.com"] as const;

/** Host used for display-only links (hrefs the user clicks). Canonical
 *  arweave.net, matching the on-chain `metaEvidenceURI`. */
export const PRIMARY_ARWEAVE_GATEWAY = ARWEAVE_GATEWAYS[0];

/** Per-gateway fetch timeout (ms) before falling through to the next host.
 *  Bounds a hung primary so the fallback still gets a chance. */
export const ARWEAVE_GATEWAY_TIMEOUT_MS = 4000;
