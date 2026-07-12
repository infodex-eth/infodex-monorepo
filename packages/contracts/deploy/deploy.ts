import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { ethers } from "hardhat";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  // M16.1: court windows / finality block-deltas / ETH price are now
  // constructor-configured; env vars override any default (e.g.
  // VOTE_WINDOW_SECONDS=30 ... SAFE_FINALITY_BLOCKS=2 for the e2e stack).
  //
  // Sepolia is the always-on demo stack: vote/appeal windows default to 60
  // SECONDS and the dispute window to 2 MINUTES there, so the full dispute
  // lifecycle (dispute-raise → vote → finalize → appeal) stays walkable in
  // minutes while buyers keep a slightly longer window to raise a dispute.
  // The windows are `immutable` in both JurorCourt and FHEListingsGate —
  // deploying Sepolia with the 24h production defaults is a mistake that
  // costs a full gate+court redeploy to undo (happened 2026-07-11). All
  // other networks keep the 24h production values.
  const isSepolia = hre.network.name === "sepolia";
  const voteWindow = process.env.VOTE_WINDOW_SECONDS ?? (isSepolia ? 60 : 86400);
  const disputeWindow = process.env.DISPUTE_WINDOW_SECONDS ?? (isSepolia ? 120 : 86400);
  const appealWindow = process.env.APPEAL_WINDOW_SECONDS ?? (isSepolia ? 60 : 86400);
  const safeFinalityBlocks = process.env.SAFE_FINALITY_BLOCKS ?? 4;
  const hardFinalityBlocks = process.env.HARD_FINALITY_BLOCKS ?? 64;

  // M25.0: ETH/USD price is now sourced from a Chainlink AggregatorV3 feed
  // (replacing the admin-set scalar), so the displayed price (the FE reads
  // `currentEthPriceUsd8Dec()`) equals the settlement price. Live networks wire
  // the canonical on-chain feed; localhost/hardhat deploys a MockV3Aggregator
  // seeded at $2000 (8-dec). Mainnet launch (its feed) is explicitly deferred.
  const ETH_USD_FEEDS: Record<string, string> = {
    // Chainlink ETH/USD on Sepolia (8-decimal, 1h heartbeat).
    sepolia: "0x694AA1769357215DE4FAC081bf1f309aDC325306",
  };
  let priceFeedAddress = ETH_USD_FEEDS[hre.network.name];
  if (!priceFeedAddress) {
    const seededPrice = process.env.ETH_PRICE_USD_8DEC ?? "200000000000"; // 2000_00000000
    const deployedMockFeed = await deploy("MockV3Aggregator", {
      from: deployer,
      args: [8, seededPrice],
      log: true,
    });
    priceFeedAddress = deployedMockFeed.address;
    console.log(`MockV3Aggregator (local ETH/USD feed): `, priceFeedAddress);
  } else {
    console.log(`Using on-chain ETH/USD feed for ${hre.network.name}: `, priceFeedAddress);
  }

  // Deploy JurorCourt
  const deployedJurorCourt = await deploy("JurorCourt", {
    from: deployer,
    args: [voteWindow],
    log: true,
  });
  console.log(`JurorCourt contract: `, deployedJurorCourt.address);

  // M22.2c: EscrowLib + DoublyLinkedListingsLib are now external
  // (delegatecall-linked) libraries rather than inlined `internal` code, to
  // keep FHEListingsGate's deployed bytecode under the EIP-170 24576-byte
  // limit. They must be deployed first so their addresses can be linked into
  // the gate below. Both are stateless (they operate on the gate's storage via
  // delegatecall), so a single deployment of each is reused by the gate.
  const deployedEscrowLib = await deploy("EscrowLib", {
    from: deployer,
    log: true,
  });
  const deployedListingsLib = await deploy("DoublyLinkedListingsLib", {
    from: deployer,
    log: true,
  });
  // M26.0b: SettlementLib is the THIRD external (delegatecall-linked) library —
  // the dispute-settlement math (`applyContingentSettlement` /
  // `applyAppealFallback`) extracted from the gate to keep its deployed bytecode
  // under EIP-170. Stateless like the other two (it runs on the gate's storage
  // via delegatecall), so a single deployment is linked into the gate below.
  const deployedSettlementLib = await deploy("SettlementLib", {
    from: deployer,
    log: true,
  });
  console.log(`EscrowLib library: `, deployedEscrowLib.address);
  console.log(`DoublyLinkedListingsLib library: `, deployedListingsLib.address);
  console.log(`SettlementLib library: `, deployedSettlementLib.address);

  // Deploy FHEListingsGate, linking the two libraries into its bytecode.
  const deployedFHEListingsGate = await deploy("FHEListingsGate", {
    from: deployer,
    args: [disputeWindow, appealWindow, safeFinalityBlocks, hardFinalityBlocks, priceFeedAddress],
    libraries: {
      EscrowLib: deployedEscrowLib.address,
      DoublyLinkedListingsLib: deployedListingsLib.address,
      SettlementLib: deployedSettlementLib.address,
    },
    log: true,
  });
  console.log(`FHEListingsGate contract: `, deployedFHEListingsGate.address);

  // Link FHEListingsGate with JurorCourt
  const listingsGate = await ethers.getContractAt(
    "FHEListingsGate",
    deployedFHEListingsGate.address,
    await ethers.getSigner(deployer),
  );

  const currentArbitrator = await listingsGate.arbitratorContract();
  if (currentArbitrator !== deployedJurorCourt.address) {
    console.log(`Linking FHEListingsGate with JurorCourt...`);
    const tx = await listingsGate.setArbitrator(deployedJurorCourt.address);
    await tx.wait();
    console.log(`Successfully linked!`);
  } else {
    console.log(`FHEListingsGate already linked to JurorCourt.`);
  }

  // M4: wire BurnerRegistry into both gates so they can resolve the wallet
  // behind a calling BurnerProxy. `01_burner.ts` runs first by alphabetic
  // prefix, so the registry deployment record is available here.
  const burnerRegistryDeployment = await get("BurnerRegistry");

  const currentGateRegistry = await listingsGate.burnerRegistry();
  if (currentGateRegistry !== burnerRegistryDeployment.address) {
    console.log(`Wiring BurnerRegistry into FHEListingsGate...`);
    const tx = await listingsGate.setBurnerRegistry(burnerRegistryDeployment.address);
    await tx.wait();
    console.log(`Successfully wired!`);
  } else {
    console.log(`FHEListingsGate already wired to BurnerRegistry.`);
  }

  const jurorCourt = await ethers.getContractAt(
    "JurorCourt",
    deployedJurorCourt.address,
    await ethers.getSigner(deployer),
  );

  // M26.1 (Finding 2): wire the reverse of `setArbitrator` above — the court now
  // gates `createDispute` to this arbitrable (OnlyArbitrable), so without it every
  // `raiseDispute → createDispute` reverts. One-shot; admin-gated on the court.
  const currentArbitrable = await jurorCourt.arbitrable();
  if (currentArbitrable !== deployedFHEListingsGate.address) {
    console.log(`Wiring FHEListingsGate as JurorCourt's arbitrable...`);
    const tx = await jurorCourt.setArbitrable(deployedFHEListingsGate.address);
    await tx.wait();
    console.log(`Successfully wired!`);
  } else {
    console.log(`JurorCourt already wired to its arbitrable.`);
  }

  const currentCourtRegistry = await jurorCourt.burnerRegistry();
  if (currentCourtRegistry !== burnerRegistryDeployment.address) {
    console.log(`Wiring BurnerRegistry into JurorCourt...`);
    const tx = await jurorCourt.setBurnerRegistry(burnerRegistryDeployment.address);
    await tx.wait();
    console.log(`Successfully wired!`);
  } else {
    console.log(`JurorCourt already wired to BurnerRegistry.`);
  }

  // M26.0 (C1): wire the BurnerProxyFactory into both gates so `_resolveWallet`
  // can authenticate the calling proxy as canonical (it reverts NotCanonicalProxy
  // unless `msg.sender == factory.predictProxyAddress(burner())`). The factory is
  // already deployed by `01_burner.ts`; mirrors the registry wiring above.
  const burnerProxyFactoryDeployment = await get("BurnerProxyFactory");

  const currentGateFactory = await listingsGate.burnerProxyFactory();
  if (currentGateFactory !== burnerProxyFactoryDeployment.address) {
    console.log(`Wiring BurnerProxyFactory into FHEListingsGate...`);
    const tx = await listingsGate.setBurnerProxyFactory(burnerProxyFactoryDeployment.address);
    await tx.wait();
    console.log(`Successfully wired!`);
  } else {
    console.log(`FHEListingsGate already wired to BurnerProxyFactory.`);
  }

  const currentCourtFactory = await jurorCourt.burnerProxyFactory();
  if (currentCourtFactory !== burnerProxyFactoryDeployment.address) {
    console.log(`Wiring BurnerProxyFactory into JurorCourt...`);
    const tx = await jurorCourt.setBurnerProxyFactory(burnerProxyFactoryDeployment.address);
    await tx.wait();
    console.log(`Successfully wired!`);
  } else {
    console.log(`JurorCourt already wired to BurnerProxyFactory.`);
  }

  // SR4: wire the two AI oracle voters that complete the v1 fast-lane voter
  // set `{admin, ai1, ai2}`. Prefer deriving each address from the voter's
  // private key (AI_ORACLE_VOTER_*_KEY — the same vars the juror bot signs
  // with, so the wired address can never drift from the key); else use an
  // explicit AI1_ADDRESS / AI2_ADDRESS; else fall back to signers[1] /
  // signers[2] for the local mnemonic so `pnpm hardhat:deploy:localhost`
  // works out of the box.
  const currentAi1 = await jurorCourt.ai1();
  const currentAi2 = await jurorCourt.ai2();
  if (currentAi1 === ethers.ZeroAddress && currentAi2 === ethers.ZeroAddress) {
    const ai1Key = process.env.AI_ORACLE_VOTER_1_KEY;
    const ai2Key = process.env.AI_ORACLE_VOTER_2_KEY;
    let ai1Address = ai1Key ? new ethers.Wallet(ai1Key).address : process.env.AI1_ADDRESS;
    let ai2Address = ai2Key ? new ethers.Wallet(ai2Key).address : process.env.AI2_ADDRESS;
    if (!ai1Address || !ai2Address) {
      const signers = await ethers.getSigners();
      if (signers.length < 3) {
        console.warn(
          `Skipping setAIVoters: AI1_ADDRESS / AI2_ADDRESS not set and only ${signers.length} signer(s) available. Wire voters with a follow-up tx before opening v1 fast-lane disputes.`,
        );
      } else {
        ai1Address = signers[1].address;
        ai2Address = signers[2].address;
      }
    }
    if (ai1Address && ai2Address) {
      console.log(`Wiring AI voters into JurorCourt (ai1=${ai1Address}, ai2=${ai2Address})...`);
      const tx = await jurorCourt.setAIVoters(ai1Address, ai2Address);
      await tx.wait();
      console.log(`Successfully wired!`);
    }
  } else {
    console.log(`JurorCourt AI voters already set (ai1=${currentAi1}, ai2=${currentAi2}).`);
  }
};

export default func;
func.id = "deploy_infodex"; // id required to prevent reexecution
func.tags = ["infodex"];
func.dependencies = ["Burner"];
