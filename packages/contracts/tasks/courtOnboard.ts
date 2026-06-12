import { task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { TaskArguments } from "hardhat/types";
import type { BurnerProxyFactory, BurnerRegistry, JurorCourt } from "../types";
import { deriveBurnerWallet } from "./lib/burnerDerivation";
import { signRegisterBurner, type BurnerSigner } from "./lib/court";

/**
 * Onboards the v1 fast-lane voter set `{admin, ai1, ai2}` for court
 * automation (JuryWiring deliverable 3). Idempotent — run once per fresh
 * deploy, any time as a health check.
 *
 * Per invocation it:
 *   1. Verifies the court wiring: `admin()` must be the deployer signer and
 *      `ai1()` / `ai2()` must match the addresses derived from
 *      `AI_ORACLE_VOTER_1_KEY` / `AI_ORACLE_VOTER_2_KEY` (the same keys the
 *      arbitration bot signs with). `setAIVoters` is one-shot, so a mismatch
 *      needs a fresh court deploy; zero addresses mean the deploy script's
 *      wiring tx never fired — re-run the deploy (contracts are reused, only
 *      missing txs re-fire).
 *   2. Ensures each voter has a registered burner + deployed `BurnerProxy`
 *      (`castVote` is proxy-gated for every caller, including admin). The
 *      burner derives via the app's deterministic EIP-712 → HKDF scheme
 *      (`tasks/lib/burnerDerivation.ts`), so re-runs — and the M16.4 e2e —
 *      resolve the same burner from the voter key alone, with zero persisted
 *      state: derive → read `burnerOwner` / `getCode` → skip what exists.
 *   3. Measures balances live and tops up from the deployer as needed: the
 *      AI voter wallets pay `fundAndRegister` gas, and each burner pays for
 *      its own `deployProxy` + every `castVote` (FHE calldata is gas-heavy).
 *
 * `--sweep` additionally returns each burner's excess above the standing
 * target to the deployer (signed by the derived burner keys) — the inverse of
 * the top-ups, mirroring the e2e global-setup's publisher-burner sweep so
 * repeated live runs stay self-sustaining instead of stranding ETH on the
 * burners.
 *
 * Usage:
 *   npx hardhat --network sepolia task:court-onboard
 *   npx hardhat --network sepolia task:court-onboard --burner-target 0.05
 *   npx hardhat --network sepolia task:court-onboard --sweep
 */

/// Top a voter wallet up to this when it cannot pay its own onboarding gas.
const WALLET_TARGET_ETH = "0.03";
/// Wallet balance below which the top-up fires.
const WALLET_MIN_ETH = "0.01";
/// Burner balance below which a registered burner gets a refill.
const BURNER_MIN_ETH = "0.008";

task(
  "task:court-onboard",
  "Verifies JurorCourt voter wiring and provisions a burner+proxy per voter",
)
  .addOptionalParam(
    "burnerTarget",
    "ETH each voter's burner is funded up to (gas for deployProxy + castVote calls)",
    "0.04",
  )
  .addFlag("sweep", "Return each burner's excess above the target to the deployer")
  .setAction(async function (taskArguments: TaskArguments, hre: HardhatRuntimeEnvironment) {
    const { ethers, deployments } = hre;

    const burnerTargetWei = ethers.parseEther(taskArguments.burnerTarget as string);
    const walletTargetWei = ethers.parseEther(WALLET_TARGET_ETH);
    const walletMinWei = ethers.parseEther(WALLET_MIN_ETH);
    const burnerMinWei = ethers.parseEther(BURNER_MIN_ETH);

    const [deployer] = await ethers.getSigners();
    const { chainId } = await ethers.provider.getNetwork();

    const court = (await ethers.getContractAt(
      "JurorCourt",
      (await deployments.get("JurorCourt")).address,
    )) as unknown as JurorCourt;
    const registry = (await ethers.getContractAt(
      "BurnerRegistry",
      (await deployments.get("BurnerRegistry")).address,
    )) as unknown as BurnerRegistry;
    const factory = (await ethers.getContractAt(
      "BurnerProxyFactory",
      (await deployments.get("BurnerProxyFactory")).address,
    )) as unknown as BurnerProxyFactory;

    console.log(`JurorCourt ${await court.getAddress()} (chainId ${chainId})`);

    // 1. Verify the one-shot voter wiring against the env keys.
    const ai1Key = process.env.AI_ORACLE_VOTER_1_KEY;
    const ai2Key = process.env.AI_ORACLE_VOTER_2_KEY;
    if (!ai1Key || !ai2Key) {
      throw new Error(
        "AI_ORACLE_VOTER_1_KEY / AI_ORACLE_VOTER_2_KEY missing from the environment — " +
          "the bot needs the voter keys themselves, not just addresses.",
      );
    }
    const ai1Wallet = new ethers.Wallet(ai1Key, ethers.provider);
    const ai2Wallet = new ethers.Wallet(ai2Key, ethers.provider);

    const [courtAdmin, courtAi1, courtAi2] = await Promise.all([
      court.admin(),
      court.ai1(),
      court.ai2(),
    ]);
    if (courtAdmin !== deployer.address) {
      throw new Error(
        `Court admin is ${courtAdmin} but the active signer is ${deployer.address} — ` +
          "run with the deployer key (SEPOLIA_PRIVATE_KEY).",
      );
    }
    if (courtAi1 === ethers.ZeroAddress || courtAi2 === ethers.ZeroAddress) {
      throw new Error(
        "JurorCourt AI voters are unwired (setAIVoters never fired). Re-run the deploy — " +
          "contracts are reused and only the missing wiring tx re-fires.",
      );
    }
    if (courtAi1 !== ai1Wallet.address || courtAi2 !== ai2Wallet.address) {
      throw new Error(
        `Wired voters (ai1=${courtAi1}, ai2=${courtAi2}) do not match the env keys ` +
          `(ai1=${ai1Wallet.address}, ai2=${ai2Wallet.address}). setAIVoters is one-shot — ` +
          "a wrong address baked at deploy time needs a fresh JurorCourt deploy.",
      );
    }
    console.log(`Voter wiring verified: admin=${courtAdmin} ai1=${courtAi1} ai2=${courtAi2}`);

    // 2 + 3. Ensure a funded burner + proxy per voter.
    const voters: { name: string; signer: BurnerSigner }[] = [
      { name: "admin", signer: deployer },
      { name: "ai1", signer: ai1Wallet },
      { name: "ai2", signer: ai2Wallet },
    ];

    for (const { name, signer } of voters) {
      console.log(`\n[${name}] wallet ${signer.address}`);
      const burner = await deriveBurnerWallet(signer, chainId, ethers.provider);

      // The deployer funds itself implicitly; only the AI wallets may need
      // a gas top-up before they can register / refill their burner.
      if (signer.address !== deployer.address) {
        const walletBal = await ethers.provider.getBalance(signer.address);
        if (walletBal < walletMinWei) {
          const topUp = walletTargetWei - walletBal;
          console.log(
            `[${name}] wallet below ${WALLET_MIN_ETH} ETH — sending ${ethers.formatEther(topUp)} from deployer`,
          );
          await (await deployer.sendTransaction({ to: signer.address, value: topUp })).wait();
        }
      }

      const owner = await registry.burnerOwner(burner.address);
      const burnerBal = await ethers.provider.getBalance(burner.address);
      if (owner === ethers.ZeroAddress) {
        const fundWei = burnerTargetWei > burnerBal ? burnerTargetWei - burnerBal : 0n;
        console.log(
          `[${name}] registering burner ${burner.address} (forwarding ${ethers.formatEther(fundWei)} ETH)`,
        );
        const sig = await signRegisterBurner(hre, burner, registry, signer.address);
        await (
          await registry.connect(signer).fundAndRegister(burner.address, sig, { value: fundWei })
        ).wait();
      } else if (owner !== signer.address) {
        throw new Error(
          `[${name}] derived burner ${burner.address} is registered to ${owner}, not ` +
            `${signer.address} — the deterministic derivation drifted from the one that ` +
            "registered it. Do NOT re-register; find the drift (see test/BurnerDerivationParity.ts).",
        );
      } else {
        console.log(`[${name}] burner ${burner.address} already registered`);
        if (burnerBal < burnerMinWei) {
          const refill = burnerTargetWei - burnerBal;
          console.log(
            `[${name}] burner below ${BURNER_MIN_ETH} ETH — refilling ${ethers.formatEther(refill)} from deployer`,
          );
          await (await deployer.sendTransaction({ to: burner.address, value: refill })).wait();
        }
      }

      const proxyAddr = await factory.predictProxyAddress(burner.address);
      if ((await ethers.provider.getCode(proxyAddr)) === "0x") {
        console.log(`[${name}] deploying BurnerProxy at ${proxyAddr} (burner pays gas)`);
        await (await factory.connect(burner).deployProxy(burner.address)).wait();
      } else {
        console.log(`[${name}] BurnerProxy already deployed at ${proxyAddr}`);
      }

      if (taskArguments.sweep) {
        // Leave the standing target plus dust headroom; only sweep what a
        // plain transfer's gas cannot eat into.
        const balance = await ethers.provider.getBalance(burner.address);
        const excess = balance - burnerTargetWei;
        if (excess > ethers.parseEther("0.002")) {
          console.log(`[${name}] sweeping ${ethers.formatEther(excess)} ETH burner → deployer`);
          await (await burner.sendTransaction({ to: deployer.address, value: excess })).wait();
        }
      }

      const [walletBal, burnerBalNow] = await Promise.all([
        ethers.provider.getBalance(signer.address),
        ethers.provider.getBalance(burner.address),
      ]);
      console.log(
        `[${name}] wallet ${ethers.formatEther(walletBal)} ETH | ` +
          `burner ${burner.address} ${ethers.formatEther(burnerBalNow)} ETH | proxy ${proxyAddr}`,
      );
    }

    console.log("\nCourt onboarding complete — all three voters provisioned.");
  });
