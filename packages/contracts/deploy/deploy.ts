import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { ethers } from "hardhat";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  // Deploy JurorCourt
  const deployedJurorCourt = await deploy("JurorCourt", {
    from: deployer,
    log: true,
  });
  console.log(`JurorCourt contract: `, deployedJurorCourt.address);

  // Deploy FHEListingsGate
  const deployedFHEListingsGate = await deploy("FHEListingsGate", {
    from: deployer,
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

  const currentCourtRegistry = await jurorCourt.burnerRegistry();
  if (currentCourtRegistry !== burnerRegistryDeployment.address) {
    console.log(`Wiring BurnerRegistry into JurorCourt...`);
    const tx = await jurorCourt.setBurnerRegistry(burnerRegistryDeployment.address);
    await tx.wait();
    console.log(`Successfully wired!`);
  } else {
    console.log(`JurorCourt already wired to BurnerRegistry.`);
  }
};

export default func;
func.id = "deploy_infodex"; // id required to prevent reexecution
func.tags = ["InfoDEX"];
func.dependencies = ["Burner"];
