import * as dotenv from "dotenv";
// Load environment variables from the .env file
dotenv.config({ override: true });

import "@fhevm/hardhat-plugin";
import "@nomicfoundation/hardhat-chai-matchers";
import "@nomicfoundation/hardhat-ethers";
import "@nomicfoundation/hardhat-verify";
import "@typechain/hardhat";
import "hardhat-contract-sizer";
import "hardhat-deploy";
import "hardhat-gas-reporter";
import type { HardhatUserConfig } from "hardhat/config";
import { vars } from "hardhat/config";
import "solidity-coverage";
import "solidity-docgen";

import "./tasks/accounts";
import "./tasks/probeWallet";
import "./tasks/seedListings";
import "./tasks/relistBundle";
import "./tasks/courtOnboard";
import "./tasks/seedDispute";
import "./tasks/arbitrate";
import "./tasks/withdraw";

// Run 'npx hardhat vars setup' to see the list of variables that need to be set
const MNEMONIC: string = vars.get(
  "MNEMONIC",
  "test test test test test test test test test test test junk",
);

// Retrieve private keys from the .env file
const SEPOLIA_PRIVATE_KEY = process.env.SEPOLIA_PRIVATE_KEY;
const ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY;
if (!ETHERSCAN_API_KEY || !SEPOLIA_PRIVATE_KEY) {
  console.error("No ETHERSCAN_API_KEY found in the process.env; make sure it's set in .env file.");
  process.exit(1);
}

const config: HardhatUserConfig = {
  defaultNetwork: "hardhat",
  namedAccounts: {
    deployer: 0,
  },
  etherscan: {
    apiKey: ETHERSCAN_API_KEY,
  },
  gasReporter: {
    currency: "USD",
    gasPrice: 0.05,
    tokenPrice: "2000.00",
    enabled: process.env.REPORT_GAS ? true : false,
    excludeContracts: [],
  },
  // M22.2c: deployed-bytecode size is now a tracked, enforced budget. The
  // EIP-170 24576-byte breach in M22.2b was only caught when the deploy
  // reverted; `strict` turns that into a compile-time failure so the wall is
  // hit loudly and early as the M22 track keeps adding gate code. NOTE: the
  // sizer prints TWO columns — `strict` enforces the LEFT *Deployed* column
  // (EIP-170, 24576 B); read THAT for headroom, NOT the RIGHT *Initcode* column
  // (EIP-3860, 49152 B). (M22.3's first feedback misread the 23.527 KiB initcode
  // value as the deployed size and under-reported headroom by ~1.6 KiB.) `except`
  // drops the template/test-only artifacts from the report (none approach the
  // limit). Run a one-off report with `pnpm run size`.
  contractSizer: {
    runOnCompile: true,
    strict: true,
    except: ["ForTest", "TestHelpers"],
  },
  networks: {
    hardhat: {
      accounts: {
        mnemonic: MNEMONIC,
        // M16.0: 25 (default is 20). The court tests now stand up burner
        // proxies for the three v1 jurors in addition to the publisher/buyer
        // burners, so a few suites need signer slots past 19. Bumping the
        // count only exposes new high indices; addresses 0..19 are unchanged.
        // M26.0 (C1): 28 — the canonical-proxy impersonation suite in
        // `test/Burner.ts` stands up its own gate+court+voters+victim stack on
        // dedicated indices 20..26 (Burner.ts runs first, so these never
        // collide with the integration suites' 0..19). Same invariant: only new
        // high indices are added; 0..24 are unchanged.
        count: 28,
      },
      chainId: 31337,
    },
    anvil: {
      accounts: {
        mnemonic: MNEMONIC,
        path: "m/44'/60'/0'/0/",
        count: 10,
      },
      chainId: 31337,
      url: "http://localhost:8545",
    },
    sepolia: {
      // If the private key exists in .env, use it. Otherwise, fallback to an empty array
      accounts: SEPOLIA_PRIVATE_KEY ? [SEPOLIA_PRIVATE_KEY] : [],
      chainId: 11155111,
      // JuryWiring deliverable 7: the arbitration daemon polls events
      // continuously and needs a non-rate-limited endpoint; the public dRPC
      // fallback is fine for one-shot deploys/tasks.
      url: process.env.SEPOLIA_RPC_URL || "https://sepolia.drpc.org",
    },
  },
  paths: {
    artifacts: "./artifacts",
    cache: "./cache",
    sources: "./contracts",
    tests: "./test",
  },
  solidity: {
    version: "0.8.27",
    settings: {
      viaIR: true,
      metadata: {
        // Not including the metadata hash
        // https://github.com/paulrberg/hardhat-template/issues/31
        bytecodeHash: "none",
      },
      // Disable the optimizer when debugging
      // https://hardhat.org/hardhat-network/#solidity-optimizer-support
      // History: M22.2b lowered 800 -> 200 to claw back ~400B after an EIP-170
      // breach; M22.2c externalized EscrowLib + DoublyLinkedListingsLib
      // (delegatecall-linked) and restored 800 (FHEListingsGate 24586 -> 23309
      // bytes, ~1267B headroom). The M22.3/M22.4 additions then eroded that to
      // ~162B (gate 24414 bytes at runs=800).
      //
      // M26.0 (C1): the canonical-proxy auth fix (`burnerProxyFactory` slot +
      // one-shot setter + the `_resolveWallet` `predictProxyAddress` gate in
      // BOTH contracts) adds ~353B to the gate, crossing the EIP-170 wall at
      // runs=800 (24766 bytes, 190B over). Lowered 800 -> 400, the MEASURED size
      // sweet spot for the gate under viaIR: 24523 bytes (53B headroom). NB the
      // relationship is NON-monotonic — runs=200 is WORSE (24568 bytes) than 400
      // for this contract. Runtime-gas impact is negligible for the Sepolia
      // testnet launch, and this is reversible before the single M26.2 redeploy.
      // Headroom is now thin: the durable in-reserve lever (extract the
      // dispute-settlement math into a third external library, per
      // milestone-feedback/M22.2c.md) is what M26.0b (C2) / M26.1 should reach
      // for if their gate additions erode the remaining ~53B. The
      // `contractSizer.strict` tripwire above fails the build the moment any
      // contract crosses 24576, so the wall is hit at compile time, not deploy.
      optimizer: {
        enabled: true,
        runs: 400,
      },
      evmVersion: "cancun",
    },
  },
  typechain: {
    outDir: "types",
    target: "ethers-v6",
  },
  docgen: {
    outputDir: "../frontend/docs",
    pages: "items",
    exclude: ["mocks/"],
  },
};

export default config;
