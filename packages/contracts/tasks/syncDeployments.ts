import * as fs from "node:fs";
import * as path from "node:path";
import { task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { TaskArguments } from "hardhat/types";
import type { FHEListingsGate, JurorCourt } from "../types";

/**
 * Re-aligns the machine-local, gitignored `deployments/<network>/` artifacts
 * with the committed frontend export (`../frontend/src/contracts.json`), then
 * proves the result against the chain before any automation trusts it.
 *
 * Why: every task resolves addresses via hardhat-deploy's `deployments.get`,
 * but `deployments/` never travels through git — after a redeploy from
 * another machine the local dir silently keeps pointing at the previous,
 * dead contracts. The committed `contracts.json` written by `export:*` is
 * the source of truth for what the live app targets, so disputes raised in
 * the UI always originate there; following it is correct by construction.
 *
 * Per invocation it:
 *   1. Asserts the export's chainId matches the active network (refuses the
 *      in-process hardhat network — nothing durable to sync there).
 *   2. Rewrites `deployments/<network>/<Name>.json` as a minimal
 *      `{ address, abi }` deployment for every exported contract — all
 *      hardhat-deploy needs to serve `deployments.get`; tasks take their
 *      ABIs from compiled artifacts anyway.
 *   3. Verifies the wiring on-chain: code exists at the four core addresses,
 *      `JurorCourt.arbitrable` ↔ `FHEListingsGate.arbitratorContract` point
 *      at each other, the court's registry/factory match the export, and the
 *      vote/appeal windows are printed. Any mismatch throws, so a chained
 *      bot start aborts instead of listening on the wrong address.
 *
 * Usage:
 *   npx hardhat --network sepolia task:sync-deployments
 */

type ExportedContracts = {
  name: string;
  chainId: string;
  contracts: Record<string, { address: string; abi: unknown[] }>;
};

const CORE = ["JurorCourt", "FHEListingsGate", "BurnerRegistry", "BurnerProxyFactory"] as const;

task(
  "task:sync-deployments",
  "Aligns deployments/<network> with the frontend contracts.json and verifies the wiring on-chain",
).setAction(async function (_taskArguments: TaskArguments, hre: HardhatRuntimeEnvironment) {
  const { ethers } = hre;
  if (hre.network.name === "hardhat") {
    throw new Error(
      "task:sync-deployments needs a persistent network (--network sepolia|localhost).",
    );
  }

  const exportPath = path.join(hre.config.paths.root, "..", "frontend", "src", "contracts.json");
  const exported = JSON.parse(fs.readFileSync(exportPath, "utf8")) as ExportedContracts;
  const { chainId } = await ethers.provider.getNetwork();
  if (BigInt(exported.chainId) !== chainId) {
    throw new Error(
      `contracts.json is a ${exported.name} (chainId ${exported.chainId}) export but the active ` +
        `network is chainId ${chainId} — run export:* for this network instead of syncing.`,
    );
  }

  const deployDir = path.join(hre.config.paths.root, "deployments", hre.network.name);
  fs.mkdirSync(deployDir, { recursive: true });
  const chainIdFile = path.join(deployDir, ".chainId");
  if (!fs.existsSync(chainIdFile)) fs.writeFileSync(chainIdFile, chainId.toString());

  console.log(`Syncing deployments/${hre.network.name} from the committed contracts.json`);
  for (const [name, { address, abi }] of Object.entries(exported.contracts)) {
    const file = path.join(deployDir, `${name}.json`);
    const previous = fs.existsSync(file)
      ? (JSON.parse(fs.readFileSync(file, "utf8")) as { address?: string }).address
      : undefined;
    fs.writeFileSync(file, `${JSON.stringify({ address, abi }, null, 2)}\n`);
    const status =
      previous === undefined ? "new" : previous === address ? "unchanged" : `was ${previous}`;
    console.log(`   ${name} ${address} (${status})`);
  }

  // Wiring proof — read-only, against the addresses just written.
  const addrOf = (name: (typeof CORE)[number]): string => {
    const entry = exported.contracts[name];
    if (!entry) throw new Error(`contracts.json has no ${name} entry — stale/partial export?`);
    return ethers.getAddress(entry.address);
  };
  for (const name of CORE) {
    if ((await ethers.provider.getCode(addrOf(name))) === "0x") {
      throw new Error(`${name} has no code at ${addrOf(name)} on ${hre.network.name}.`);
    }
  }
  const court = (await ethers.getContractAt(
    "JurorCourt",
    addrOf("JurorCourt"),
  )) as unknown as JurorCourt;
  const gate = (await ethers.getContractAt(
    "FHEListingsGate",
    addrOf("FHEListingsGate"),
  )) as unknown as FHEListingsGate;
  const [arbitrable, arbitrator, registry, factory, voteWindow, appealWindow] = await Promise.all([
    court.arbitrable(),
    gate.arbitratorContract(),
    court.burnerRegistry(),
    court.burnerProxyFactory(),
    court.voteWindow(),
    gate.appealWindow(),
  ]);
  const expectAddr = (label: string, actual: string, expected: string) => {
    if (ethers.getAddress(actual) !== expected) {
      throw new Error(`${label} is ${actual}, expected ${expected} — export and chain disagree.`);
    }
  };
  expectAddr("JurorCourt.arbitrable", arbitrable, addrOf("FHEListingsGate"));
  expectAddr("FHEListingsGate.arbitratorContract", arbitrator, addrOf("JurorCourt"));
  expectAddr("JurorCourt.burnerRegistry", registry, addrOf("BurnerRegistry"));
  expectAddr("JurorCourt.burnerProxyFactory", factory, addrOf("BurnerProxyFactory"));
  console.log(
    `Wiring verified: gate ↔ court linked, registry + factory match ` +
      `(voteWindow ${voteWindow}s, appealWindow ${appealWindow}s).`,
  );
});
