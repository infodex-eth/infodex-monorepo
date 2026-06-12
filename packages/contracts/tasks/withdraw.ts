import { task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { TaskArguments } from "hardhat/types";
import type { FHEListingsGate } from "../types";

/**
 * Drains the active signer's `pendingWithdrawals` balance from the gate
 * (JuryWiring funding hygiene). Every value-emitting dispute/settle path
 * credits `pendingWithdrawals[wallet]` rather than transferring — so seed /
 * arbitrate runs accumulate the deployer's refunds, juror payouts, and
 * sold-out stake returns here until someone calls `withdrawFromEscrow()`
 * (EOA-callable, keyed by `msg.sender`). M16.3-Live's funding notes flag the
 * same drain for the e2e wallets.
 *
 * Usage:
 *   npx hardhat --network sepolia task:withdraw
 */
task("task:withdraw", "Drains the caller's pendingWithdrawals from FHEListingsGate").setAction(
  async function (_taskArguments: TaskArguments, hre: HardhatRuntimeEnvironment) {
    const { ethers, deployments } = hre;
    const [caller] = await ethers.getSigners();
    const gate = (await ethers.getContractAt(
      "FHEListingsGate",
      (await deployments.get("FHEListingsGate")).address,
    )) as unknown as FHEListingsGate;

    const pending = await gate.getPendingBalance(caller.address);
    if (pending === 0n) {
      console.log(`Nothing to withdraw for ${caller.address}`);
      return;
    }
    console.log(`Withdrawing ${ethers.formatEther(pending)} ETH to ${caller.address}...`);
    await (await gate.connect(caller).withdrawFromEscrow()).wait();
    const balance = await ethers.provider.getBalance(caller.address);
    console.log(`Done. Wallet balance now ${ethers.formatEther(balance)} ETH.`);
  },
);
