import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";

/**
 * Probe the active deployer wallet: prints the deployer address and its ETH
 * balance. Useful for verifying which account is configured before deploying
 * or interacting with contracts.
 *
 * Usage:
 *   npx hardhat --network localhost task:probe-wallet
 *   npx hardhat --network sepolia task:probe-wallet
 */
task("task:probe-wallet", "Prints the active deployer address and ETH balance").setAction(
  async function (_taskArguments: TaskArguments, hre) {
    const { ethers } = hre;

    const signers = await ethers.getSigners();
    if (signers.length === 0) {
      throw new Error(
        "No signers configured for this network. " +
          "Set SEPOLIA_PRIVATE_KEY in your .env file (or MNEMONIC for local networks).",
      );
    }
    const deployer = signers[0];

    console.log("Active deployer address:", deployer.address);

    const balance = await ethers.provider.getBalance(deployer.address);
    console.log("Account balance:", ethers.formatEther(balance), "ETH");
  },
);
