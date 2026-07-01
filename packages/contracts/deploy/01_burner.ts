import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

/// Deploys the `BurnerRegistry` + `BurnerProxyFactory` singletons used by
/// the listing-creation flow:
///
///   - `BurnerRegistry` records the `burnerEOA → wallet` mapping that
///     `FHEListingsGate.createListing` and `JurorCourt.castVote` consult to
///     resolve the wallet identity for FHE ACL.
///   - `BurnerProxyFactory` is the CREATE2 deployer for per-user
///     `BurnerProxy` instances. EOAs cannot execute `CREATE2` directly, so
///     every burner-signed proxy deployment goes through this factory.
///     Its address is part of the proxy's CREATE2 prediction, which is why
///     the factory itself is a network-level singleton.
///
/// `BurnerProxy` instances are normally NOT deployed here — there is one
/// proxy per user, deployed via `BurnerProxyFactory.deployProxy(burnerEOA)`
/// as part of the first-listing flow. We deploy a single SENTINEL proxy
/// (`BurnerProxy(deployer)`) anyway so that `hardhat export` captures its
/// ABI into `packages/frontend/src/contracts.{json,ts}`. The frontend will
/// reach real per-user proxies via `BurnerProxyFactory.predictProxyAddress`
/// and instantiate them with that ABI — the sentinel's own address is
/// ignored by the frontend. Spec acceptance §M3: "Frontend `contracts.ts`
/// carries `BurnerRegistry` and `BurnerProxy` ABIs."
const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  const deployedBurnerRegistry = await deploy("BurnerRegistry", {
    from: deployer,
    log: true,
  });
  console.log(`BurnerRegistry contract: `, deployedBurnerRegistry.address);

  const deployedBurnerProxyFactory = await deploy("BurnerProxyFactory", {
    from: deployer,
    log: true,
  });
  console.log(`BurnerProxyFactory contract: `, deployedBurnerProxyFactory.address);

  // ABI sentinel — see header comment. Bound to the deployer so the
  // sentinel itself remains harmless (no third party can call its
  // `executeBatch`).
  const deployedBurnerProxySentinel = await deploy("BurnerProxy", {
    from: deployer,
    args: [deployer],
    log: true,
  });
  console.log(
    `BurnerProxy ABI sentinel (not used at runtime): `,
    deployedBurnerProxySentinel.address,
  );
};

export default func;
func.id = "deploy_burner_registry"; // id required to prevent reexecution
func.tags = ["Burner", "infodex"];
