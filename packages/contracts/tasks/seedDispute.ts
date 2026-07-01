import { task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { TaskArguments } from "hardhat/types";
import type { BurnerProxy, BurnerProxyFactory, BurnerRegistry, FHEListingsGate } from "../types";
import { deriveBurnerWallet } from "./lib/burnerDerivation";
import { ensureBalanceForCall } from "./lib/court";

/**
 * Mints an arbitration target from the contracts package alone (JuryWiring
 * deliverable 6): creates a fresh fully-staked one-copy listing through the
 * deployer's onboarded burner proxy (the publisher), buys it from a DISTINCT
 * buyer wallet (`SEED_BUYER_KEY`), and raises a `Small`-tier dispute — from the
 * buyer, per EscrowLib's `OnlyBuyer` — with `value = snapshotCourtCostWei +
 * snapshotDeterrenceWei` (the shape M16.3's case 23 proved live). M26.1's
 * Finding-4 `SelfPurchase` guard now reverts a publisher buying their own
 * listing from the same wallet, so the deployer can no longer self-buy; the
 * buyer must be a second funded key. The seller/publisher still resolves to the
 * deployer (the `admin` voter), so seller-side (majority-loser) appeals stay
 * drivable via `task:arbitrate`; buyer-side (tie) appeals are NOT, since the
 * buyer is outside the controlled `{admin, ai1, ai2}` voter set.
 *
 * On the short-window stack the dispute window is ~30s from the buy — the
 * task submits `raiseDispute` immediately after the buy receipt, which fits
 * comfortably (two consecutive blocks). The VOTE window then starts at
 * `raiseDispute`; to actually vote in time, either run the arbitration
 * daemon alongside (`task:arbitrate`) or use the inline
 * `task:arbitrate --seed` mode, which calls this task and votes in the same
 * process.
 *
 * Requires `task:court-onboard` to have run once (the deployer's burner
 * proxy is reused as the listing publisher) and `SEED_BUYER_KEY` set to a
 * distinct Sepolia key (topped up from the deployer for the buy + dispute).
 *
 * Usage:
 *   npx hardhat --network sepolia task:seed-dispute
 *   npx hardhat --network sepolia task:seed-dispute --price-cents 1500
 */
task("task:seed-dispute", "Creates a listing, buys it from a distinct buyer, and raises a Small dispute")
  .addOptionalParam("priceCents", "Listing price in USD cents", "1000")
  .setAction(async function (taskArguments: TaskArguments, hre: HardhatRuntimeEnvironment) {
    const { ethers, deployments, fhevm } = hre;
    await fhevm.initializeCLIApi();

    const priceCents = BigInt(parseInt(taskArguments.priceCents as string, 10));
    if (priceCents <= 0n) throw new Error("--price-cents must be a positive integer");

    const [deployer] = await ethers.getSigners();
    const { chainId } = await ethers.provider.getNetwork();

    // M26.2 (Finding 4): the buyer must be a DISTINCT wallet — a deployer
    // self-buy reverts `SelfPurchase` now that the publisher resolves to the
    // deployer. Threaded like the other seed keys (a raw env key → provider
    // wallet); it pays for the buy + dispute (topped up from the deployer).
    const buyerKey = process.env.SEED_BUYER_KEY;
    if (!buyerKey) {
      throw new Error(
        "SEED_BUYER_KEY missing from the environment — the seed buyer must be a distinct " +
          "funded key (a deployer self-buy reverts SelfPurchase under Finding 4).",
      );
    }
    const buyer = new ethers.Wallet(buyerKey, ethers.provider);
    if (buyer.address === deployer.address) {
      throw new Error(
        `SEED_BUYER_KEY resolves to the deployer ${deployer.address} — it must be a distinct ` +
          "wallet from the publisher, or buyListing reverts SelfPurchase.",
      );
    }

    const gateAddr = (await deployments.get("FHEListingsGate")).address;
    const gate = (await ethers.getContractAt(
      "FHEListingsGate",
      gateAddr,
    )) as unknown as FHEListingsGate;
    const registry = (await ethers.getContractAt(
      "BurnerRegistry",
      (await deployments.get("BurnerRegistry")).address,
    )) as unknown as BurnerRegistry;
    const factory = (await ethers.getContractAt(
      "BurnerProxyFactory",
      (await deployments.get("BurnerProxyFactory")).address,
    )) as unknown as BurnerProxyFactory;

    // Reuse the deployer's onboarded burner proxy as the publisher identity.
    const burner = await deriveBurnerWallet(deployer, chainId, ethers.provider);
    if ((await registry.burnerOwner(burner.address)) !== deployer.address) {
      throw new Error(
        `Deployer burner ${burner.address} is not registered — run task:court-onboard first.`,
      );
    }
    const proxyAddr = await factory.predictProxyAddress(burner.address);
    if ((await ethers.provider.getCode(proxyAddr)) === "0x") {
      throw new Error(
        `Deployer BurnerProxy missing at ${proxyAddr} — run task:court-onboard first.`,
      );
    }
    const proxy = (await ethers.getContractAt("BurnerProxy", proxyAddr, burner)) as BurnerProxy;

    // Mirror the contract's integer math so the listing is exactly fully
    // staked (sentinel 0) and the buy / dispute values are precise. M25.0: the
    // price now comes from the on-chain Chainlink feed via the getter (was the
    // `ethPriceUsd8Dec` storage scalar).
    // M26.2 (Finding 5): mirror the contract's scale-then-divide snapshot
    // (`FHEListingsGate.createListing`) EXACTLY — the `weiPerCent` multiply
    // happens BEFORE the `/100`, else cheap prices truncate the percentage
    // components below the on-chain snapshot and `raiseDispute`'s `msg.value >=
    // snapshotCourtCost + snapshotDeterrence` check reverts sub-$0.34.
    // BASE_COURT_COST_WEI is the wei-flat 0.0025 ether floor.
    const ethPriceUsd8Dec = await gate.currentEthPriceUsd8Dec();
    const weiPerCent = 10n ** 24n / ethPriceUsd8Dec;
    const courtCostWei = ethers.parseEther("0.0025") + (priceCents * 3n * weiPerCent) / 100n;
    const deterrenceWei = (priceCents * 10n * weiPerCent) / 100n;
    const stakeWei = courtCostWei + deterrenceWei;
    const listingCostWei = priceCents * weiPerCent;

    // The burner funds the create (stake forwards through the proxy) and its
    // own gas; the FHE-carrying executeBatch estimates ~1.4M gas, so cover
    // the node's upfront `value + gasLimit × maxFeePerGas` check.
    await ensureBalanceForCall(
      hre,
      deployer,
      burner.address,
      stakeWei,
      2_000_000n,
      "publisher burner",
    );

    // The distinct buyer (a plain EOA) pays the buy value + the dispute value
    // plus gas for both txs; top it up from the deployer in one shot. 2M gas
    // covers buyListing (~300k) + the FHE-cross-contract raiseDispute (~600k).
    await ensureBalanceForCall(
      hre,
      deployer,
      buyer.address,
      listingCostWei + courtCostWei + deterrenceWei,
      2_000_000n,
      "buyer wallet",
    );

    // 1. Create the listing via the proxy (the only call shape the gate
    // accepts). One copy → the buy below sells it out and the stake's
    // sold-out refund path participates in settlement like the e2e cases.
    const suffix = `${Date.now().toString().slice(-6)}`;
    const enc = await fhevm
      .createEncryptedInput(gateAddr, proxyAddr)
      .add128(BigInt(`0x${suffix}1`))
      .encrypt();
    const createData = gate.interface.encodeFunctionData("createListing", [
      ethers.encodeBytes32String(`Jury seed ${suffix}`),
      priceCents,
      0, // NumCopiesCategory.One
      0, // ReleaseStrategy.SoftFinality
      1,
      enc.handles[0] as unknown as string,
      enc.inputProof as unknown as string,
      "0x000000000000000000000001",
      ethers.keccak256(ethers.toUtf8Bytes(`jury-seed-manifest-${suffix}`)),
      `ipfs://jury-seed-${suffix}`,
    ]);
    console.log(
      `Creating listing (price ${priceCents}¢, stake ${ethers.formatEther(stakeWei)} ETH)...`,
    );
    const createReceipt = await (
      await proxy.executeBatch([{ to: gateAddr, value: stakeWei, data: createData }], {
        value: stakeWei,
      })
    ).wait();
    const listingIdx = parseEventArg(
      gate,
      createReceipt!.logs,
      gateAddr,
      "ListingPosted",
      "listingIdx",
    );
    console.log(`Listing ${listingIdx} created.`);

    // 2. Buy with the distinct buyer wallet (buyers are plain EOAs). M22.3
    // (M-COVER) added the `minCoverageWei` reserve-or-revert floor; pass 0 —
    // the one-copy listing is fully staked, so the buy reserves the whole
    // coverage ceiling (`min(freeStake, courtCost + deterrence)`) regardless.
    console.log(
      `Buying listing ${listingIdx} for ${ethers.formatEther(listingCostWei)} ETH (buyer ${buyer.address})...`,
    );
    const buyReceipt = await (
      await gate.connect(buyer).buyListing(listingIdx, 0n, { value: listingCostWei })
    ).wait();
    const escrowId = parseEventArg(gate, buyReceipt!.logs, gateAddr, "CopyPurchased", "escrowId");
    console.log(`Escrow ${escrowId} opened.`);

    // 3. Raise the dispute immediately — the short-window stack's dispute
    // window is ~30s from the buy.
    const disputeValue = courtCostWei + deterrenceWei;
    console.log(
      `Raising Small dispute on escrow ${escrowId} (value ${ethers.formatEther(disputeValue)} ETH)...`,
    );
    const disputeReceipt = await (
      await gate
        .connect(buyer)
        .raiseDispute(escrowId, 0, "ar://evidence", { value: disputeValue })
    ).wait();
    const disputeId = parseEventArg(gate, disputeReceipt!.logs, gateAddr, "Dispute", "_disputeID");
    console.log(
      `Dispute ${disputeId} created (escrow ${escrowId}, listing ${listingIdx}). ` +
        `The ~30s vote window is running — drive it with task:arbitrate.`,
    );

    return { listingIdx, escrowId, disputeId };
  });

/// Pull one named arg out of the first matching event in a receipt's logs,
/// scoped to the expected emitter.
function parseEventArg(
  gate: FHEListingsGate,
  logs: readonly { address: string; topics: readonly string[]; data: string }[],
  emitter: string,
  eventName: string,
  argName: string,
): bigint {
  for (const log of logs) {
    if (log.address.toLowerCase() !== emitter.toLowerCase()) continue;
    try {
      const parsed = gate.interface.parseLog({ topics: [...log.topics], data: log.data });
      if (parsed?.name === eventName) return parsed.args[argName] as bigint;
    } catch {
      // not one of the gate's events — keep scanning
    }
  }
  throw new Error(`Event ${eventName} not found in receipt`);
}
