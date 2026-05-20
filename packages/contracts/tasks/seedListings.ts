import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";

/**
 * Seeds the local (or remote) node with sample FHEListingsGate listings.
 *
 * As of M4, `FHEListingsGate.createListing` rejects direct EOA calls — it
 * requires `msg.sender` to be a `BurnerProxy` whose `burner()` is registered
 * in `BurnerRegistry`. This task therefore:
 *   1. Reuses the existing `BurnerRegistry` + `BurnerProxyFactory` from the
 *      `hardhat-deploy` records.
 *   2. Derives an in-memory burner EOA (via `ethers.Wallet.createRandom()`)
 *      bound to the publisher signer for the duration of the task. The
 *      burner is funded with enough ETH from `signers[0]` to pay gas for
 *      proxy deployment and `executeBatch` calls. Crucially, the publisher
 *      registers the burner under its own wallet address — the resolved
 *      wallet inside `createListing` will therefore equal `signers[0]`, so
 *      `publisherStake[signers[0]]` continues to be a meaningful counterpart
 *      to the seeded listings.
 *   3. Routes each `createListing` through `proxy.executeBatch`.
 *
 * Because `BurnerRegistry.burnerOwner` is append-only, re-running the task
 * after a fresh node restart works; re-running it without restarting will
 * reuse the existing registration if the same burner address is supplied
 * (it isn't here — a new random burner per invocation, which is acceptable
 * because the registry is keyed by burner not wallet).
 *
 * Usage:
 *   npx hardhat --network localhost task:seed-listings
 *   npx hardhat --network localhost task:seed-listings --count 5
 *   npx hardhat --network sepolia task:seed-listings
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
    const publisher = signers[0];
    console.log("Seeding data with publisher wallet:", publisher.address);

    const FHEListingsGateDeployment = await deployments.get("FHEListingsGate");
    const BurnerRegistryDeployment = await deployments.get("BurnerRegistry");
    const BurnerProxyFactoryDeployment = await deployments.get("BurnerProxyFactory");

    const listingsGate = await ethers.getContractAt(
      "FHEListingsGate",
      FHEListingsGateDeployment.address,
    );
    const burnerRegistry = await ethers.getContractAt(
      "BurnerRegistry",
      BurnerRegistryDeployment.address,
    );
    const burnerProxyFactory = await ethers.getContractAt(
      "BurnerProxyFactory",
      BurnerProxyFactoryDeployment.address,
    );

    // 1. Stake on behalf of the publisher if not already done
    const currentStake = await listingsGate.publisherStake(publisher.address);
    if (currentStake === 0n) {
      const STAKE_AMOUNT = ethers.parseEther("0.001");
      console.log("Staking ETH for publisher...");
      const stakeTx = await listingsGate.connect(publisher).depositStake({ value: STAKE_AMOUNT });
      await stakeTx.wait();
      console.log("Stake deposited!");
    } else {
      console.log("Publisher already staked, skipping stake deposit.");
    }

    // 2. Set up an ephemeral burner + proxy for the publisher (M4 requirement).
    const ephemeralBurner = ethers.Wallet.createRandom().connect(ethers.provider);
    console.log("Ephemeral burner EOA:", ephemeralBurner.address);

    // Phase 1: the burner must sign an EIP-712 `RegisterBurner({wallet})`
    // payload that the wallet forwards to `fundAndRegister`. Construct the
    // domain from the deployed registry's chain + verifyingContract so the
    // sig matches what the contract expects.
    const network = await ethers.provider.getNetwork();
    const registerSig = await ephemeralBurner.signTypedData(
      {
        name: "InfoDEX-BurnerRegistry",
        version: "1",
        chainId: network.chainId,
        verifyingContract: BurnerRegistryDeployment.address,
      },
      { RegisterBurner: [{ name: "wallet", type: "address" }] },
      { wallet: publisher.address },
    );

    // Fund the burner with enough to cover proxy deployment + N x executeBatch
    // calls. Generous overcount — the publisher signer typically has 10000
    // ETH on localhost / hardhat, so cost is negligible.
    const BURNER_FUNDING = ethers.parseEther("0.05");
    console.log("Registering burner (sig-gated) and forwarding gas funds...");
    const registerTx = await burnerRegistry
      .connect(publisher)
      .fundAndRegister(ephemeralBurner.address, registerSig, { value: BURNER_FUNDING });
    await registerTx.wait();

    console.log("Deploying BurnerProxy via factory...");
    const deployTx = await burnerProxyFactory
      .connect(ephemeralBurner)
      .deployProxy(ephemeralBurner.address);
    await deployTx.wait();

    const proxyAddr = await burnerProxyFactory.predictProxyAddress(ephemeralBurner.address);
    console.log("BurnerProxy at:", proxyAddr);
    const burnerProxy = await ethers.getContractAt("BurnerProxy", proxyAddr, ephemeralBurner);

    // 3. Create listings via proxy.executeBatch
    console.log(`Creating ${count} listing(s) via BurnerProxy...`);
    for (let i = 0; i < count; i++) {
      const uniqueSuffix = Date.now().toString().slice(-4) + "-" + i;
      const titleStr = `Seed Title ${uniqueSuffix}`;
      const title = "0x" + Buffer.from(titleStr.padEnd(32, "\0")).toString("hex");
      const priceCentsUSD = 1000 + i * 100;
      const copiesCategory = 1; // FINITE
      const releaseStrategy = 0; // ON_PAYMENT
      const numCopies = 10;
      const iv = "0x000000000000000000000001"; // M4 placeholder IV (12 bytes)
      // Phase 1: `createListing` rejects bytes32(0). A deterministic
      // non-zero placeholder keeps the seed task self-consistent until M11
      // wires the real manifestId from the ANS-104 bundle.
      const manifestId = ethers.keccak256(ethers.toUtf8Bytes(`seed-manifest-${uniqueSuffix}`));

      const clearKey = BigInt(12345678 + i);

      // FHE input MUST be encrypted against the proxy address — that is the
      // `msg.sender` the FHE precompile sees inside `createListing`.
      const encryptedPayload = await fhevm
        .createEncryptedInput(FHEListingsGateDeployment.address, proxyAddr)
        .add128(clearKey)
        .encrypt();

      const createCalldata = listingsGate.interface.encodeFunctionData("createListing", [
        title,
        priceCentsUSD,
        copiesCategory,
        releaseStrategy,
        numCopies,
        encryptedPayload.handles[0],
        encryptedPayload.inputProof,
        iv,
        manifestId,
        `ipfs://mock-uri-${i}-${uniqueSuffix}`,
      ]);

      const tx = await burnerProxy.executeBatch([
        { to: FHEListingsGateDeployment.address, value: 0n, data: createCalldata },
      ]);
      await tx.wait();
      console.log(`Listing ${i + 1} ('${titleStr}') created!`);
    }

    console.log("Seeding complete!");
  });
