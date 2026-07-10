import { task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { TaskArguments } from "hardhat/types";
import type { BurnerProxy, BurnerProxyFactory, BurnerRegistry, FHEListingsGate } from "../types";

import { deriveBurnerWallet } from "./lib/burnerDerivation";

/**
 * Recover the stake locked in the deployer's unsold listings by delisting them
 * all in ONE `BurnerProxy.executeBatch` and sweeping the pooled refunds to the
 * deployer wallet (pre-redeploy cleanup: the seeded listings' ephemeral
 * publisher burners were `Wallet.createRandom()` — keys gone — but
 * `delistListing` only requires SOME canonical proxy whose burner resolves to
 * `listing.publisher`, and the deployer's deterministic admin burner
 * (court-onboard) qualifies).
 *
 * Mechanics: each inner `delistListing` refunds `stakedWei` to `msg.sender`
 * (the proxy — the documented delist+relist intermediate-balance design), so
 * the batch appends one final raw call sending the pooled total (plus any
 * pre-existing proxy balance) to the deployer. Listings with live escrows are
 * skipped (`HasLiveEscrows` would revert the whole batch).
 *
 * Usage:
 *   npx hardhat --network sepolia task:recover-seeded-stakes            # dry-run (default)
 *   npx hardhat --network sepolia task:recover-seeded-stakes --execute
 */
task(
  "task:recover-seeded-stakes",
  "Delists all the deployer's escrow-free unsold listings via the admin burner proxy and sweeps the refunds to the deployer",
)
  .addFlag("execute", "Send the batch (default: dry-run report only)")
  .setAction(async function (args: TaskArguments, hre: HardhatRuntimeEnvironment) {
    const { ethers, deployments } = hre;
    const [deployer] = await ethers.getSigners();
    const chainId = (await ethers.provider.getNetwork()).chainId;

    const gate = (await ethers.getContractAt(
      "FHEListingsGate",
      (await deployments.get("FHEListingsGate")).address,
    )) as unknown as FHEListingsGate;
    const registry = (await ethers.getContractAt(
      "BurnerRegistry",
      (await deployments.get("BurnerRegistry")).address,
    )) as unknown as BurnerRegistry;
    const factory = (await ethers.getContractAt(
      "BurnerProxyFactory",
      (await deployments.get("BurnerProxyFactory")).address,
    )) as unknown as BurnerProxyFactory;

    // The deployer's deterministic burner (same derivation court-onboard uses).
    const burner = await deriveBurnerWallet(deployer, chainId, ethers.provider);
    const owner = await registry.burnerOwner(burner.address);
    if (owner !== deployer.address) {
      throw new Error(
        `burner ${burner.address} is not registered to the deployer (owner=${owner}) — run task:court-onboard first`,
      );
    }
    const proxyAddr = await factory.predictProxyAddress(burner.address);
    if ((await ethers.provider.getCode(proxyAddr)) === "0x") {
      throw new Error(`canonical proxy ${proxyAddr} not deployed — run task:court-onboard first`);
    }
    const proxy = (await ethers.getContractAt("BurnerProxy", proxyAddr)) as unknown as BurnerProxy;

    // Walk the unsold sentinel list and pick the deployer's escrow-free rows.
    const targets: { idx: bigint; stakedWei: bigint }[] = [];
    let skipped = 0;
    let cursor = 0n;
    for (;;) {
      const [objs, idxs] = await gate.getListings(cursor, 20, true);
      for (let i = 0; i < idxs.length; i++) {
        if (objs[i].publisher !== deployer.address) {
          skipped++;
          console.log(`skip #${idxs[i]}: publisher ${objs[i].publisher} is not the deployer`);
        } else if (objs[i].liveEscrowCount !== 0n) {
          skipped++;
          console.log(`skip #${idxs[i]}: ${objs[i].liveEscrowCount} live escrow(s)`);
        } else {
          targets.push({ idx: idxs[i], stakedWei: objs[i].stakedWei });
        }
      }
      if (idxs.length < 20) break;
      cursor = idxs[idxs.length - 1] + 4n;
    }

    const stakeTotal = targets.reduce((acc, t) => acc + t.stakedWei, 0n);
    const proxyPreBalance = await ethers.provider.getBalance(proxyAddr);
    const sweepWei = stakeTotal + proxyPreBalance;
    console.log(
      `${targets.length} delistable listings (skipped ${skipped}); locked stake ${ethers.formatEther(stakeTotal)} ETH; proxy pre-balance ${ethers.formatEther(proxyPreBalance)} ETH`,
    );
    if (targets.length === 0) return;

    const calls = targets.map((t) => ({
      to: gate.target as string,
      value: 0n,
      data: gate.interface.encodeFunctionData("delistListing", [t.idx]),
    }));
    calls.push({ to: deployer.address, value: sweepWei, data: "0x" });

    if (!args.execute) {
      console.log(
        `DRY RUN — would executeBatch ${calls.length} calls (${targets.length} delists + sweep ${ethers.formatEther(sweepWei)} ETH to ${deployer.address}). Re-run with --execute.`,
      );
      return;
    }

    const before = await ethers.provider.getBalance(deployer.address);
    const tx = await proxy.connect(burner).executeBatch(calls);
    console.log(`executeBatch sent: ${tx.hash}`);
    const receipt = await tx.wait();
    const after = await ethers.provider.getBalance(deployer.address);
    console.log(
      `Done in block ${receipt?.blockNumber}, gas ${receipt?.gasUsed}. Deployer ${ethers.formatEther(before)} → ${ethers.formatEther(after)} ETH (+${ethers.formatEther(after - before)}).`,
    );
  });
