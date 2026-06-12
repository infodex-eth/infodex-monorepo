// Operational probe for the live short-window stack (M16.4 dev aid; not a test).
// Usage: node e2e/probe-stack.mjs [--restore-price <8dec>]
import { createPublicClient, createWalletClient, http, parseAbi, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import * as dotenv from "dotenv";
import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(dir, ".env.local") });

const j = JSON.parse(fs.readFileSync(resolve(dir, "../src/contracts.json"), "utf8"));
const GATE = j.contracts.FHEListingsGate.address;
const COURT = j.contracts.JurorCourt.address;
const pc = createPublicClient({ chain: sepolia, transport: http(process.env.E2E_SEPOLIA_RPC_URL) });

const abi = parseAbi([
  "function ethPriceUsd8Dec() view returns (uint256)",
  "function setEthPriceUsd(uint256)",
  "function nextDisputeId() view returns (uint256)",
  "function disputes(uint256) view returns (address,uint256,uint256,uint256,uint8,uint256,uint256,uint256,uint8,uint8,uint128)",
  "function getEscrow(uint256) view returns ((address,uint48,uint8,address,uint64,address,uint96,uint96,uint48))",
  "function disputeToEscrow(uint256) view returns (uint256)",
  "function getPendingBalance(address) view returns (uint256)",
]);

console.log("gate", GATE, "court", COURT);
const price = await pc.readContract({ address: GATE, abi, functionName: "ethPriceUsd8Dec" });
console.log("ethPriceUsd8Dec:", price.toString());

const restoreIdx = process.argv.indexOf("--restore-price");
if (restoreIdx > -1) {
  const target = BigInt(process.argv[restoreIdx + 1]);
  if (price !== target) {
    const admin = privateKeyToAccount(process.env.E2E_ADMIN_PK);
    const wc = createWalletClient({ account: admin, chain: sepolia, transport: http(process.env.E2E_SEPOLIA_RPC_URL) });
    const hash = await wc.writeContract({ address: GATE, abi, functionName: "setEthPriceUsd", args: [target] });
    await pc.waitForTransactionReceipt({ hash });
    console.log("restored price to", target.toString(), "tx", hash);
  } else {
    console.log("price already at target");
  }
}

const next = await pc.readContract({ address: COURT, abi, functionName: "nextDisputeId" });
console.log("nextDisputeId:", next.toString());
for (let i = next - 1n; i >= 0n && i >= next - 3n; i--) {
  const d = await pc.readContract({ address: COURT, abi, functionName: "disputes", args: [i] });
  const escrowId = await pc.readContract({ address: GATE, abi, functionName: "disputeToEscrow", args: [i] });
  const e = await pc.readContract({ address: GATE, abi, functionName: "getEscrow", args: [escrowId] });
  console.log(
    `dispute ${i}: courtStatus=${d[4]} votes=${d[7]} round=${d[9]} voteDeadline=${new Date(Number(d[3]) * 1000).toISOString()}`,
    `| escrow ${escrowId}: status=${e[2]} retrialDeadline=${new Date(Number(e[8]) * 1000).toISOString()}`,
  );
}

for (const [name, pk] of [
  ["publisher", process.env.E2E_PUBLISHER_PK],
  ["buyer", process.env.E2E_BUYER_PK],
  ["admin", process.env.E2E_ADMIN_PK],
  ["ai1", process.env.E2E_AI1_PK],
  ["ai2", process.env.E2E_AI2_PK],
]) {
  if (!pk) continue;
  const a = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
  const [bal, pend] = await Promise.all([
    pc.getBalance({ address: a.address }),
    pc.readContract({ address: GATE, abi, functionName: "getPendingBalance", args: [a.address] }),
  ]);
  console.log(`${name} ${a.address} balance=${formatEther(bal)} pending=${formatEther(pend)}`);
}
