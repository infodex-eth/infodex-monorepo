import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";

/**
 * Seeds the local (or remote) node with sample FHEListingsGate listings.
 *
 * SR3 (`STAKE_REDESIGN_SPEC.md` §3.1.1): stake is per-listing —
 * `createListing` is `payable` and `msg.value` becomes `listing.stakedWei`.
 * Listings whose stake meets `snapshotCourtCostWei + snapshotDeterrenceWei`
 * land in sentinel 0 (default feed); under-staked listings land in sentinel
 * 3 and v1's frontend does not render them. This task always stakes above
 * the threshold so every seeded listing appears in the default feed.
 *
 * `createListing` rejects direct EOA calls — `msg.sender` must be a
 * `BurnerProxy` whose `burner()` is registered in `BurnerRegistry`. The
 * task therefore:
 *   1. Reuses the existing `BurnerRegistry` + `BurnerProxyFactory` from the
 *      `hardhat-deploy` records.
 *   2. Derives an in-memory burner EOA (via `ethers.Wallet.createRandom()`)
 *      and has it sign the EIP-712 `RegisterBurner({wallet})` payload that
 *      `signers[0]` forwards via `fundAndRegister` — funding the burner
 *      with `count * STAKE_PER_LISTING + gas headroom` in one shot. The
 *      resolved wallet inside `createListing` is `signers[0]`.
 *   3. Routes each `createListing` through `proxy.executeBatch`, attaching
 *      `STAKE_PER_LISTING` to both the outer batch (so the burner forwards
 *      ETH into the proxy) and the inner `Call.value` (so the proxy
 *      forwards into the payable `createListing`).
 *
 * `BurnerRegistry.burnerOwner` is append-only, but each invocation derives
 * a fresh burner so re-running across or within node lifetimes always
 * succeeds (the registry is keyed by burner, not wallet).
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

    // SR3 per-listing stake. At the contract's pinned ETH/USD the
    // courtCost + deterrence threshold for a $10–$12 listing is ~0.0033 ETH;
    // STAKE_PER_LISTING comfortably clears it so every seeded listing lands
    // in sentinel 0 (default feed) rather than sentinel 3 (under-staked).
    const STAKE_PER_LISTING = ethers.parseEther("0.01");

    // 1. Set up an ephemeral burner + proxy for the publisher (M4 requirement).
    const ephemeralBurner = ethers.Wallet.createRandom().connect(ethers.provider);
    console.log("Ephemeral burner EOA:", ephemeralBurner.address);

    // Phase 1: the burner must sign an EIP-712 `RegisterBurner({wallet})`
    // payload that the wallet forwards to `fundAndRegister`. Construct the
    // domain from the deployed registry's chain + verifyingContract so the
    // sig matches what the contract expects.
    const network = await ethers.provider.getNetwork();
    const registerSig = await ephemeralBurner.signTypedData(
      {
        name: "infodex-BurnerRegistry",
        version: "1",
        chainId: network.chainId,
        verifyingContract: BurnerRegistryDeployment.address,
      },
      { RegisterBurner: [{ name: "wallet", type: "address" }] },
      { wallet: publisher.address },
    );

    // Fund the burner with N x STAKE_PER_LISTING (forwarded to createListing
    // through the proxy) plus generous gas headroom for proxy deployment +
    // executeBatch calls. The publisher signer holds 10000 ETH on localhost
    // / hardhat, so the overcount is negligible.
    const burnerFunding = STAKE_PER_LISTING * BigInt(count) + ethers.parseEther("0.05");
    console.log("Registering burner (sig-gated) and forwarding gas + stake funds...");
    const registerTx = await burnerRegistry
      .connect(publisher)
      .fundAndRegister(ephemeralBurner.address, registerSig, { value: burnerFunding });
    await registerTx.wait();

    console.log("Deploying BurnerProxy via factory...");
    const deployTx = await burnerProxyFactory
      .connect(ephemeralBurner)
      .deployProxy(ephemeralBurner.address);
    await deployTx.wait();

    const proxyAddr = await burnerProxyFactory.predictProxyAddress(ephemeralBurner.address);
    console.log("BurnerProxy at:", proxyAddr);
    const burnerProxy = await ethers.getContractAt("BurnerProxy", proxyAddr, ephemeralBurner);

    // 2. Create listings via proxy.executeBatch
    console.log(`Creating ${count} listing(s) via BurnerProxy...`);
    for (let i = 0; i < count; i++) {
      const uniqueSuffix = Date.now().toString().slice(-4) + "-" + i;
      const titleStr = `Seed Title ${uniqueSuffix}`;
      const title = "0x" + Buffer.from(titleStr.padEnd(32, "\0")).toString("hex");
      const priceCentsUSD = 1000 + i * 100;
      const copiesCategory = 1; // NumCopiesCategory.N
      const releaseStrategy = 0; // ReleaseStrategy.SoftFinality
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

      const tx = await burnerProxy.executeBatch(
        [
          { to: FHEListingsGateDeployment.address, value: STAKE_PER_LISTING, data: createCalldata },
        ],
        { value: STAKE_PER_LISTING },
      );
      await tx.wait();
      console.log(
        `Listing ${i + 1} ('${titleStr}') created with ${ethers.formatEther(STAKE_PER_LISTING)} ETH stake.`,
      );
    }

    console.log("Seeding complete!");
  });
