# InfoDEX — contracts

The Hardhat **FHEVM** Solidity project behind InfoDEX, a privacy-preserving
information marketplace. Listing content keys are sealed with Fully Homomorphic
Encryption (Zama's FHEVM); buyers purchase into per-copy escrow; and a fast-lane
arbitration court resolves disputes on-chain — no operator ever holds the
plaintext.

Part of the [InfoDEX monorepo](../../README.md); the SPA that consumes these
contracts lives in [`../frontend`](../frontend).

## Contracts

- `FHEListingsGate` — the marketplace gate: encrypted listings, per-copy escrow,
  per-listing stake binding, settlement.
- `EscrowLib` / `DoublyLinkedListingsLib` — externalized (delegatecall-linked)
  libraries for the escrow ledger and the listing linked-lists.
- `JurorCourt` — the v1 fast-lane arbitration court (`{admin, ai1, ai2}` voter
  set, 2-of-3 quorum, permissionless public-decryption finalization).
- `BurnerRegistry` / `BurnerProxy` / `BurnerProxyFactory` — the burner-identity
  stack; publish/vote writes route through a registered `BurnerProxy`.

## Quick start

### Prerequisites

- **Node.js** ≥ 20 and **pnpm** (the workspace package manager).
- Hardhat vars for live networks:

  ```bash
  npx hardhat vars set MNEMONIC
  npx hardhat vars set INFURA_API_KEY
  # optional, for Etherscan contract verification:
  npx hardhat vars set ETHERSCAN_API_KEY
  ```

### Compile & test

```bash
pnpm compile        # compile (runs TypeChain after)
pnpm test           # run the full test suite
pnpm coverage       # coverage report
pnpm lint           # solhint + eslint + prettier
```

### Deploy & export ABIs

The frontend consumes the committed `../frontend/src/contracts.{json,ts}`. After
any deploy, regenerate them with the matching `export:*` script — the ABIs only
refresh via a **deploy + export** cycle (see the deploy discipline in the root
and per-package `internal-docs.md`).

```bash
# Local: start a node in one terminal, deploy + export in another.
pnpm chain
pnpm deploy:localhost && pnpm export:local

# Sepolia (the only network that exercises FHE + Turbo end-to-end):
pnpm deploy:sepolia && pnpm export:sepolia
pnpm verify:sepolia <CONTRACT_ADDRESS>   # optional Etherscan verification
```

## Hardhat tasks

Contract interaction is done through Hardhat tasks in `tasks/` (never `scripts/`).
Run `npx hardhat --help` for the full list; common ones are `task:probe-wallet`,
`task:seed-listings`, `task:court-onboard`, `task:seed-dispute`, and
`task:arbitrate`. See [`internal-docs.md`](internal-docs.md) for task conventions, Solidity
style, the FHEVM testing patterns, and the outstanding architecture-debt list.

## License

The InfoDEX protocol contracts are **source-available** under the **Business
Source License 1.1** (BUSL-1.1) — non-production use is free, a non-commercial
production grant applies, and it converts to GPL-2.0-or-later on 2028-06-23. See
[LICENSE](LICENSE) and the monorepo [LICENSING.md](../../LICENSING.md).

The ERC-792 arbitration interfaces (`IArbitrable.sol`, `IArbitrator.sol`) are
third-party code under the **MIT** license (© Kleros) — see [NOTICE](../../NOTICE).
BUSL-1.1 is *source-available*, not OSI "open source."
