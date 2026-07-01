import { task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { TaskArguments } from "hardhat/types";
import type { FHEListingsGate, JurorCourt } from "../types";

/**
 * M26.2 post-redeploy auth-revert smoke (roadmap step 8). Confirms — LIVE on the
 * freshly deployed contracts — that the M26 security guards are wired:
 *   - Finding 2: a non-gate `createDispute` caller reverts `OnlyArbitrable`.
 *   - C1 (gate): a non-canonical proxy calling `delistListing` reverts
 *     `NotCanonicalProxy`.
 *   - C1 (court): a non-canonical proxy calling `castVote` reverts
 *     `NotCanonicalProxy`.
 *
 * The non-canonical caller is an `ImpersonatorProxy` (BurnerTestHelpers.sol) —
 * the same spoof `test/Burner.ts` uses for Exploits A/B — deployed at a
 * NON-canonical address (not `factory.predictProxyAddress(burner)`), so
 * `_resolveWallet` rejects it. `_resolveWallet` runs before any FHE decode in
 * `castVote` and before the publisher/state checks in `delistListing`, so dummy
 * args are enough: all three checks are read-only `staticCall`s (no state
 * change, no spend beyond the one ImpersonatorProxy deploy).
 *
 * Needs an existing listing (`--listing-idx`, default 0 — the first seed) for
 * the delist check; the dispute id (`--dispute-id`) need not exist (the auth
 * check precedes the dispute read). C2's multi-copy invariant is NOT staged here
 * (expensive) — its evidence is the local JurorCourtSR5 + SolvencyInvariant
 * Phase 6 tests (M26.0b).
 *
 * Usage:
 *   npx hardhat --network sepolia task:verify-redeploy
 *   npx hardhat --network sepolia task:verify-redeploy --listing-idx 0
 */
task("task:verify-redeploy", "Confirms C1 (NotCanonicalProxy) + Finding 2 (OnlyArbitrable) live")
  .addOptionalParam("listingIdx", "An existing listing index for the delist check", "0")
  .addOptionalParam("disputeId", "A dispute id for the castVote check (need not exist)", "0")
  .setAction(async function (taskArguments: TaskArguments, hre: HardhatRuntimeEnvironment) {
    const { ethers, deployments } = hre;
    const [deployer] = await ethers.getSigners();

    const gateAddr = (await deployments.get("FHEListingsGate")).address;
    const courtAddr = (await deployments.get("JurorCourt")).address;
    const gate = (await ethers.getContractAt("FHEListingsGate", gateAddr)) as unknown as FHEListingsGate;
    const court = (await ethers.getContractAt("JurorCourt", courtAddr)) as unknown as JurorCourt;
    console.log(`Gate ${gateAddr}\nCourt ${courtAddr}`);

    let passed = 0;
    let failed = 0;
    // Match either the decoded custom-error name (when the staticCalled
    // contract's ABI knows it) or its 4-byte selector (when the revert data is
    // bubbled verbatim through ImpersonatorProxy, whose ABI does not declare it).
    const expectRevert = async (label: string, fn: () => Promise<unknown>, errName: string) => {
      const selector = ethers.id(`${errName}()`).slice(0, 10).toLowerCase();
      try {
        await fn();
        console.log(`  ✗ ${label}: expected ${errName}, but the call SUCCEEDED`);
        failed++;
      } catch (error) {
        const blob = (
          JSON.stringify(error, Object.getOwnPropertyNames(error as object)) +
          (error instanceof Error ? error.message : String(error))
        ).toLowerCase();
        if (blob.includes(errName.toLowerCase()) || blob.includes(selector)) {
          console.log(`  ✓ ${label}: reverted ${errName}`);
          passed++;
        } else {
          console.log(`  ✗ ${label}: reverted with something else (not ${errName})`);
          console.log(`     ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
          failed++;
        }
      }
    };

    // 1. Finding 2 — a non-gate caller cannot open a dispute.
    await expectRevert(
      "Finding 2  createDispute from a non-arbitrable caller",
      () => court.connect(deployer).createDispute.staticCall(2n, "0x"),
      "OnlyArbitrable",
    );

    // 2 + 3. C1 — a non-canonical proxy cannot delist or vote.
    const impArtifact = await hre.artifacts.readArtifact("ImpersonatorProxy");
    const impFactory = new ethers.ContractFactory(impArtifact.abi, impArtifact.bytecode, deployer);
    const imp = await impFactory.deploy(deployer.address);
    await imp.waitForDeployment();
    const impAddr = await imp.getAddress();
    console.log(`  deployed ImpersonatorProxy at ${impAddr} (falsely claims burner ${deployer.address})`);

    const delistData = gate.interface.encodeFunctionData("delistListing", [
      BigInt(taskArguments.listingIdx as string),
    ]);
    await expectRevert(
      "C1 (gate)  delistListing via a non-canonical proxy",
      () => imp.getFunction("forward").staticCall(gateAddr, delistData),
      "NotCanonicalProxy",
    );

    const castData = court.interface.encodeFunctionData("castVote", [
      BigInt(taskArguments.disputeId as string),
      ethers.ZeroHash,
      "0x",
    ]);
    await expectRevert(
      "C1 (court) castVote via a non-canonical proxy",
      () => imp.getFunction("forward").staticCall(courtAddr, castData),
      "NotCanonicalProxy",
    );

    console.log(`\ntask:verify-redeploy — ${passed} passed, ${failed} failed`);
    if (failed > 0) throw new Error(`${failed} live auth-revert confirmation(s) failed`);
  });
