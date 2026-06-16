import * as dotenv from "dotenv";
// Load environment variables from the .env file
dotenv.config({ override: true });

import "@fhevm/hardhat-plugin";
import "@nomicfoundation/hardhat-chai-matchers";
import "@nomicfoundation/hardhat-ethers";
import "@nomicfoundation/hardhat-verify";
import "@typechain/hardhat";
import "hardhat-deploy";
import "hardhat-gas-reporter";
import type { HardhatUserConfig } from "hardhat/config";
import { vars } from "hardhat/config";
import "solidity-coverage";
import "solidity-docgen";

import "./tasks/accounts";
import "./tasks/FHECounter";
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
  networks: {
    hardhat: {
      accounts: {
        mnemonic: MNEMONIC,
        // M16.0: 25 (default is 20). The court tests now stand up burner
        // proxies for the three v1 jurors in addition to the publisher/buyer
        // burners, so a few suites need signer slots past 19. Bumping the
        // count only exposes new high indices; addresses 0..19 are unchanged.
        count: 25,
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
      // M22.2b: lowered 800 -> 200. M1's appellant-wallet ternary pushed
      // FHEListingsGate to 24586 bytes (10 over the EIP-170 24576 limit);
      // runs=200 brings it to 24173 (~400B headroom) so it stays deployable on
      // Sepolia (M22.6) as the M22 track keeps adding code. Trade-off: a small
      // permanent runtime-gas increase in exchange for smaller deploy size.
      optimizer: {
        enabled: true,
        runs: 200,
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
