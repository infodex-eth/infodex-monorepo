# infodex — frontend

The infodex web app: a static SPA for a privacy-preserving information
marketplace built on Zama's FHEVM. Sellers publish encrypted listings, buyers
purchase into per-copy escrow, and disputes route to an on-chain arbitration
court — with the listing content keys sealed under Fully Homomorphic Encryption
so no operator ever holds the plaintext.

Part of the [infodex monorepo](../../README.md); the Hardhat contracts live in
[`../contracts`](../contracts).

## Stack

- **UI**: Preact, Tailwind CSS v4, DaisyUI, Vite.
- **Routing**: `wouter-preact`.
- **Chain reads/writes**: `viem`.
- **Client-side FHE**: `@zama-fhe/relayer-sdk` (encrypts listing content keys in
  the browser; lazy-loaded so it only ships on the publish path).
- **Permaweb storage**: Turbo (`@ardrive/turbo-sdk`) — ANS-104 bundled Arweave
  uploads.

## Chains

The chain selector offers three chains; per-chain capabilities are centralized in
`src/lib/chain-config.ts` and read via `featuresFor(chainId)`:

| chain              | ETH/USD feed | Turbo bundler | Browser FHE writes |
| ------------------ | ------------ | ------------- | ------------------ |
| Mainnet (1)        | yes          | yes           | no                 |
| Sepolia (11155111) | yes          | yes           | yes                |
| Hardhat (31337)    | no           | no            | no                 |

Browser-side FHE writes (`createListing` / `castVote`) are **Sepolia-only** —
Zama's hosted relayer is not on Mainnet, and the local node has no relayer or
precompile mocks outside in-process Mocha tests. Mainnet runs the read-side
surface (price feed + Turbo); Hardhat (chainId 31337) is read-only. UI components
must consult `featuresFor(chain.id)` rather than hardcoding chain IDs.

## Commands

- `pnpm dev` — start the Vite dev server.
- `pnpm build` — typechecked production build (use this to verify changes).
- `pnpm test` — run the vitest suite.

End-to-end FHE + Turbo testing happens on Sepolia (the contracts package's
`pnpm deploy:sepolia` deploys the same contracts there); localhost gives a fast
loop for read calls only.

## Further reading

- [`internal-docs.md`](internal-docs.md) — in-package conventions (wallet/burner model, connect
  modal, per-chain feature flags, local dev loop).
- [`docs/listing-creation-flow.md`](docs/listing-creation-flow.md) — the
  authoritative publish-flow spec (burner identity derivation, AES + FHE +
  ANS-104 signing, on-chain commit shapes, cross-device recovery).
- [`docs/buyer-flow.md`](docs/buyer-flow.md) — the buyer-side flow spec.

## License

The infodex frontend application is **source-available** under the **Business
Source License 1.1** (BUSL-1.1) — non-production use is free, a non-commercial
production grant applies, and it converts to GPL-2.0-or-later on 2028-06-23. See
[LICENSE](LICENSE).

The reusable **SDK-core** modules inside `src/lib/` (encryption, key derivation,
and contract-interaction primitives) are licensed separately under the
**Functional Source License 1.1** (FSL-1.1-ALv2; → Apache-2.0 after 2 years). The
exact file list and full map are in the monorepo
[LICENSING.md](../../LICENSING.md). BUSL-1.1 and FSL are *source-available*, not
OSI "open source."
