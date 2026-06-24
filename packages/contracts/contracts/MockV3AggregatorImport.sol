// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// M25.0: pull Chainlink's `MockV3Aggregator` into the Hardhat compilation set.
//
// Hardhat only compiles `contracts/**` plus their transitive imports; a contract
// that lives under `node_modules/@chainlink/contracts/**` is never compiled (and
// so has no artifact / TypeChain type) unless something in `contracts/` imports
// it. This file exists solely to force that compilation so:
//   - `getContractFactory("MockV3Aggregator")` works in the unit tests, and
//   - `hardhat-deploy`'s `deploy("MockV3Aggregator", …)` can stand up a local
//     ETH/USD feed for the localhost / hardhat networks (see `deploy/deploy.ts`).
//
// Test/local only — the live Sepolia (and the deferred mainnet) deploy wires the
// real on-chain Chainlink `AggregatorV3` feed into `FHEListingsGate`, never this
// mock. Mirrors the repo's vendored-interface pattern (the Kleros ERC-792
// interfaces in `IArbitrable.sol` / `IArbitrator.sol`).
//
// solhint-disable-next-line no-unused-import
import {MockV3Aggregator} from "@chainlink/contracts/src/v0.8/tests/MockV3Aggregator.sol";
