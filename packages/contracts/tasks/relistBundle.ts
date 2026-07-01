import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";

/**
 * Demonstrates the SR2 bundled `delistListing + createListing` flow against
 * a running node. Doubles as a frontend integration template — the same
 * call shape (`BurnerProxy.executeBatch([delistListing, createListing])`)
 * is what the publish-page UI will issue when a publisher edits a listing's
 * stake (`STAKE_REDESIGN_SPEC.md` §3.2.1).
 *
 * Flow:
 *   1. Ephemeral burner + CREATE2-deployed proxy (same pattern as
 *      `task:seed-listings`), registered against `signers[0]` as the wallet.
 *   2. Create an "old" listing with `--old-stake-wei`.
 *   3. Bundle `delistListing(oldIdx) + createListing(new)` in a single
 *      `executeBatch`, attaching outer `msg.value = max(0, newStake -
 *      oldStake)` so the proxy can fund the new listing from refund +
 *      attached value.
 *
 * Usage:
 *   npx hardhat --network localhost task:relist-bundle
 *   npx hardhat --network localhost task:relist-bundle --old-stake-wei 1000000000000000 --new-stake-wei 2000000000000000
 */
task("task:relist-bundle", "Walks SR2's bundled delist+relist flow")
  .addOptionalParam("oldStakeWei", "Stake for the initial listing (wei)", "1000000000000000")
  .addOptionalParam("newStakeWei", "Stake for the replacement listing (wei)", "2000000000000000")
  .setAction(async function (taskArguments: TaskArguments, hre) {
    const { ethers, deployments, fhevm } = hre;
    await fhevm.initializeCLIApi();

    const oldStake = BigInt(taskArguments.oldStakeWei as string);
    const newStake = BigInt(taskArguments.newStakeWei as string);

    const signers = await ethers.getSigners();
    const publisher = signers[0];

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

    // Ephemeral burner + sig-gated registration.
    const ephemeralBurner = ethers.Wallet.createRandom().connect(ethers.provider);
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

    console.log("Publisher wallet:    ", publisher.address);
    console.log("Ephemeral burner EOA:", ephemeralBurner.address);

    await (
      await burnerRegistry
        .connect(publisher)
        .fundAndRegister(ephemeralBurner.address, registerSig, {
          value: ethers.parseEther("0.05"),
        })
    ).wait();
    await (
      await burnerProxyFactory.connect(ephemeralBurner).deployProxy(ephemeralBurner.address)
    ).wait();
    const proxyAddr = await burnerProxyFactory.predictProxyAddress(ephemeralBurner.address);
    const burnerProxy = await ethers.getContractAt("BurnerProxy", proxyAddr, ephemeralBurner);
    console.log("Proxy:               ", proxyAddr);

    async function buildCreateCalldata(
      title: string,
      clearKey: bigint,
      manifestSeed: string,
    ): Promise<string> {
      const titleBytes = "0x" + Buffer.from(title.padEnd(32, "\0")).toString("hex");
      const encrypted = await fhevm
        .createEncryptedInput(FHEListingsGateDeployment.address, proxyAddr)
        .add128(clearKey)
        .encrypt();
      return listingsGate.interface.encodeFunctionData("createListing", [
        titleBytes,
        1000,
        0, // NumCopiesCategory.One
        0, // ReleaseStrategy.SoftFinality
        1,
        encrypted.handles[0],
        encrypted.inputProof,
        "0x000000000000000000000001",
        ethers.keccak256(ethers.toUtf8Bytes(manifestSeed)),
        `ipfs://relist-bundle-${manifestSeed}`,
      ]);
    }

    // The listings array is `public Listing[]`, indices are sequential. We
    // capture the count before each create so we know which idx the new
    // listing lands at without scanning the publisher profile.
    async function nextIdx(): Promise<bigint> {
      let idx = 0n;
      while (true) {
        try {
          await listingsGate.listings(idx);
        } catch {
          return idx;
        }
        idx += 1n;
      }
    }

    const oldIdx = await nextIdx();
    const oldCalldata = await buildCreateCalldata("Old listing", 0xfeed01n, `old-${Date.now()}`);
    await (
      await burnerProxy.executeBatch(
        [{ to: FHEListingsGateDeployment.address, value: oldStake, data: oldCalldata }],
        { value: oldStake },
      )
    ).wait();
    console.log(`Old listing at idx ${oldIdx.toString()} with stakedWei = ${oldStake.toString()}`);

    // Bundle: delist(oldIdx) + create(new). Outer msg.value tops up the
    // diff when newStake > oldStake; otherwise the proxy retains the
    // unused refund as an unspent balance.
    const delistCalldata = listingsGate.interface.encodeFunctionData("delistListing", [oldIdx]);
    const newCalldata = await buildCreateCalldata(
      "New listing",
      0xfeed02n,
      `new-${Date.now()}`,
    );
    const outerValue = newStake > oldStake ? newStake - oldStake : 0n;
    const newIdx = await nextIdx();

    await (
      await burnerProxy.executeBatch(
        [
          { to: FHEListingsGateDeployment.address, value: 0n, data: delistCalldata },
          { to: FHEListingsGateDeployment.address, value: newStake, data: newCalldata },
        ],
        { value: outerValue },
      )
    ).wait();
    console.log(`Bundle landed. Outer msg.value = ${outerValue.toString()}`);

    const oldListing = await listingsGate.listings(oldIdx);
    const newListing = await listingsGate.listings(newIdx);
    console.log(
      `Old listing #${oldIdx.toString()}: status=${oldListing.status.toString()} stakedWei=${oldListing.stakedWei.toString()}`,
    );
    console.log(
      `New listing #${newIdx.toString()}: status=${newListing.status.toString()} stakedWei=${newListing.stakedWei.toString()}`,
    );

    const proxyBal = await ethers.provider.getBalance(proxyAddr);
    console.log(`Proxy residual balance: ${proxyBal.toString()} wei`);
    console.log("Done.");
  });
