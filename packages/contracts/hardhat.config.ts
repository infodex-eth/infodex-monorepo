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
import "./tasks/verifyRedeploy";
import "./tasks/syncDeployments";
import "./tasks/recoverSeededStakes";
import "./tasks/captureDemoListings";
import "./tasks/seedDemoListings";
import "./tasks/lifecycleSepolia";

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
  // M26.2: raise the mocha per-test timeout well above the 40s default. Under
  // `solidity-coverage` the bytecode is instrumented and runs ~6x slower, so the
  // heaviest test (`SolvencyInvariant.ts`'s interleaved concurrent-dispute
  // invariant — extended with M26.0b's Phase 6) overran the 40s ceiling and
  // failed the deferred coverage gate on slower boxes. This is test-runner
  // config only (no bytecode impact); normal `test` runs finish each case in
  // <2s, so the higher ceiling only removes spurious coverage-run timeouts.
  mocha: {
    timeout: 300000,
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
        bytecodeHash: "none",
        // M26.0b: also drop the trailing CBOR blob (the solc-version bytes that
        // `bytecodeHash:"none"` leaves behind) — a flat 12 B off every deployed
        // contract (solc >=0.8.21). Fine for the testnet launch (loses on-chain
        // metadata). See EIP-170-CODE-SIZE-REDUCTION-STRATEGIES.md §5.2.
        appendCBOR: false,
      },
      // Disable the optimizer when debugging
      // https://hardhat.org/hardhat-network/#solidity-optimizer-support
      // History: M22.2b lowered 800 -> 200 to claw back ~400B after an EIP-170
      // breach; M22.2c externalized EscrowLib + DoublyLinkedListingsLib
      // (delegatecall-linked) and restored 800 (FHEListingsGate 24586 -> 23309
      // bytes, ~1267B headroom). The M22.3/M22.4 additions then eroded that to
      // ~162B (gate 24414 bytes at runs=800). M26.0 (C1) added the
      // canonical-proxy auth fix (~353B), crossing the wall at runs=800 (24766
      // bytes), so it was lowered 800 -> 400 (24523 bytes, 53B headroom).
      //
      // M26.0b: lowered 400 -> 300. The runs<->size relationship is sharply
      // NON-monotonic for this contract under viaIR (measured sweep in
      // EIP-170-CODE-SIZE-REDUCTION-STRATEGIES.md §5.1): the size MINIMUM is the
      // 250-300 plateau (24475 bytes), NOT 400 — 300 beats 400 by 48B. runs=200
      // is a local MAXIMUM (24568 bytes, worse than both 300 and 400); >=600
      // blows the limit. Gas impact is negligible for the Sepolia testnet launch
      // and this is reversible before the single M26.2 redeploy. Combined with
      // `appendCBOR:false` (a flat -12B) the build-only floor is 24463 bytes.
      // M26.0b also lands the durable lever the prior note flagged: the dispute-
      // settlement math (`_applyContingentSettlement`) is extracted into a third
      // external delegatecall library, `SettlementLib` (study §5.5), freeing
      // ~1240B so the gate sits near 23223 bytes with ~1353B headroom for the
      // remaining M26 additions. The `contractSizer.strict` tripwire above fails
      // the build the moment any contract crosses 24576, so the wall is hit at
      // compile time, not deploy.
      optimizer: {
        enabled: true,
        runs: 300,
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
