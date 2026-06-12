// Zero-tx smoke of the relayer-SDK-in-Node path the M16.4 automation rides
// (M16.4 dev aid; not a test): instance init, input encryption scoped to a
// proxy, and publicDecrypt of an already-settled dispute's round-0 ballots
// (marked publicly decryptable on-chain by that dispute's own finalize).
import { createPublicClient, http, parseAbi } from "viem";
import { sepolia } from "viem/chains";
import * as dotenv from "dotenv";
import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/node";

const dir = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(dir, ".env.local") });

const j = JSON.parse(fs.readFileSync(resolve(dir, "../src/contracts.json"), "utf8"));
const GATE = j.contracts.FHEListingsGate.address;
const COURT = j.contracts.JurorCourt.address;
const RPC = process.env.E2E_SEPOLIA_RPC_URL;
const pc = createPublicClient({ chain: sepolia, transport: http(RPC) });

const abi = parseAbi([
  "function admin() view returns (address)",
  "function ai1() view returns (address)",
  "function ai2() view returns (address)",
  "function ballotOf(uint256,uint8,address) view returns (bytes32)",
  "function decryptionPending(uint256,uint8) view returns (bool)",
]);

console.time("createInstance");
const instance = await createInstance({ ...SepoliaConfig, network: RPC });
console.timeEnd("createInstance");

// Encrypt a ballot scoped to (court, caller) — shape check only; any valid
// address works as the caller slot for this probe.
console.time("encrypt");
const built = await instance.createEncryptedInput(COURT, GATE).add128(1n).encrypt();
console.timeEnd("encrypt");
console.log("encrypt → handles:", built.handles.length, "proofBytes:", built.inputProof.length);

// publicDecrypt the newest settled dispute's round-0 ballots.
const disputeId = Number(process.argv[2] ?? 9);
const [admin, ai1, ai2] = await Promise.all(
  ["admin", "ai1", "ai2"].map((f) => pc.readContract({ address: COURT, abi, functionName: f })),
);
const round = Number(process.argv[3] ?? 0);
const pending = await pc.readContract({
  address: COURT,
  abi,
  functionName: "decryptionPending",
  args: [BigInt(disputeId), round],
});
console.log(`dispute ${disputeId} round ${round} decryptionPending=${pending}`);
const handles = await Promise.all(
  [admin, ai1, ai2].map((w) =>
    pc.readContract({
      address: COURT,
      abi,
      functionName: "ballotOf",
      args: [BigInt(disputeId), round, w],
    }),
  ),
);
console.log("handles:", handles);
console.time("publicDecrypt");
const res = await instance.publicDecrypt(handles);
console.timeEnd("publicDecrypt");
console.log("clearValues:", res.clearValues);
console.log("abiEncodedClearValues:", res.abiEncodedClearValues);
console.log("proofBytes:", res.decryptionProof.length);
