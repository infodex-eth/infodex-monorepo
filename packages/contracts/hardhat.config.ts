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
    except: ["FHECounter", "ForTest", "TestHelpers"],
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
      // M22.2c: restored to 800 (the M22.2b stopgap had lowered 800 -> 200 to
      // claw back ~400B after the EIP-170 breach). EscrowLib + DoublyLinkedListingsLib
      // are now external (delegatecall-linked) libraries instead of inlined
      // `internal` code, which lifts ~1.3KB out of FHEListingsGate's deployed
      // bytecode AT runs=800 (the inlined footprint the optimizer unrolls grows
      // with runs, so externalizing saves more here than at runs=200). Net:
      // FHEListingsGate 24586 -> 23309 bytes at runs=800 (~1267B headroom under
      // the 24576 limit) WITH the runtime-gas of runs=800 recovered. The
      // `contractSizer.strict` tripwire above now fails the build if any
      // contract crosses 24576, so a future regression surfaces at compile time
      // (not at deploy). If the M22.3/M22.4 additions erode the headroom, the
      // in-reserve lever is extracting the dispute-settlement math into a third
      // external library (see milestone-feedback/M22.2c.md).
      optimizer: {
        enabled: true,
        runs: 800,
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
