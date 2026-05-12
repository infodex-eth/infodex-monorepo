import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { ethers } from "hardhat";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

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
};

export default func;
func.id = "deploy_infodex"; // id required to prevent reexecution
func.tags = ["InfoDEX"];
