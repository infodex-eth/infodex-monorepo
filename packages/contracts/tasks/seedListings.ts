import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";

/**
 * Seeds the local (or remote) node with sample FHEListingsGate listings.
 *
 * Because listings require FHE-encrypted access keys, this task calls
 * `fhevm.initializeCLIApi()` to boot the FHEVM runtime outside of a test
 * context. This replaces the need to run the seed logic as a Mocha test.
 *
 * The task is idempotent with respect to publisher staking: if the publisher
 * account already has a stake it is skipped, so the task can be run multiple
 * times safely.
 *
 * Usage:
 *   npx hardhat --network localhost task:seed-listings
 *   npx hardhat --network localhost task:seed-listings --count 5
 *   npx hardhat --network sepolia task:seed-listings
 *   npx hardhat --network sepolia task:seed-listings --count 5
 */
task("task:seed-listings", "Seeds FHEListingsGate with sample encrypted listings")
  .addOptionalParam("count", "Number of listings to create (default: 3)", "3")
  .setAction(async function (taskArguments: TaskArguments, hre) {
    const { ethers, deployments, fhevm } = hre;

    // Initialise the FHEVM CLI API so encrypted inputs work outside test context
    await fhevm.initializeCLIApi();

    const count = parseInt(taskArguments.count as string);
    if (!Number.isInteger(count) || count <= 0) {
      throw new Error("--count must be a positive integer");
    }

    const signers = await ethers.getSigners();
    console.log("Seeding data with publisher:", signers[0].address);

    const FHEListingsGateDeployment = await deployments.get("FHEListingsGate");
    const listingsGate = await ethers.getContractAt(
      "FHEListingsGate",
      FHEListingsGateDeployment.address,
    );

    // 1. Stake on behalf of the publisher if not already done
    const currentStake = await listingsGate.publisherStake(signers[0].address);
    if (currentStake === 0n) {
      const STAKE_AMOUNT = ethers.parseEther("0.001");
      console.log("Staking ETH for publisher...");
      const stakeTx = await listingsGate.connect(signers[0]).depositStake({ value: STAKE_AMOUNT });
      await stakeTx.wait();
      console.log("Stake deposited!");
    } else {
      console.log("Publisher already staked, skipping stake deposit.");
    }

    // 2. Create listings with FHE-encrypted access keys
    console.log(`Creating ${count} listing(s)...`);
    for (let i = 0; i < count; i++) {
      const uniqueSuffix = Date.now().toString().slice(-4) + "-" + i;
      const titleStr = `Seed Title ${uniqueSuffix}`;
      const title = "0x" + Buffer.from(titleStr.padEnd(32, "\0")).toString("hex");
      const priceCentsUSD = 1000 + i * 100; // $10, $11, $12, ...
      const copiesCategory = 1; // FINITE
      const releaseStrategy = 0; // ON_PAYMENT
      const numCopies = 10;

      const clearKey = BigInt(12345678 + i);

      // Encrypt the content access key for the listing
      const encryptedPayload = await fhevm
        .createEncryptedInput(FHEListingsGateDeployment.address, signers[0].address)
        .add128(clearKey)
        .encrypt();

      const tx = await listingsGate
        .connect(signers[0])
        .createListing(
          title,
          priceCentsUSD,
          copiesCategory,
          releaseStrategy,
          numCopies,
          encryptedPayload.handles[0],
          encryptedPayload.inputProof,
          `ipfs://mock-uri-${i}-${uniqueSuffix}`,
        );
      await tx.wait();
      console.log(`Listing ${i + 1} ('${titleStr}') created!`);
    }

    console.log("Seeding complete!");
  });
