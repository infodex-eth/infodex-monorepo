import {
  BurnerProxy,
  BurnerProxy__factory,
  BurnerProxyFactory,
  BurnerProxyFactory__factory,
  BurnerRegistry,
  BurnerRegistry__factory,
  EthRejector,
  EthRejector__factory,
  ReentrancyAttacker,
  ReentrancyAttacker__factory,
} from "../types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers } from "hardhat";

// Signer assignments deliberately use indices well above the range consumed
// by the other suites in this directory (`FHEListingsGate.ts`,
// `JurorCourtEscrowIntegration.ts`) to avoid cross-test contamination: those
// suites use `ethSigners[0..]` through `ethSigners[3 + i]` for buyers/jurors.
// Hardhat does not reset signer balances between test files; any in-place
// balance mutation (or even gas spend) by Burner tests would otherwise leave
// the integration suite under-funded when run after this one. By staying on
// indices 10+ we operate on accounts no other suite touches, and the tests
// stay safe to alphabetically interleave (Burner.ts sorts first).
type Signers = {
  deployer: HardhatEthersSigner;
  alice: HardhatEthersSigner; // wallet #1 (legitimate registrant)
  bob: HardhatEthersSigner; // wallet #2 (front-run attempt)
  burner: HardhatEthersSigner; // burner EOA controlled by alice
  attacker: HardhatEthersSigner; // unrelated wallet for negative auth tests
  sink: HardhatEthersSigner; // value-transfer recipient (balance asserted via delta)
};

// Helper: compute CREATE2 address for BurnerProxy(burnerEOA) deployed by
// `BurnerProxyFactory` at `factoryAddr`. Mirrors the factory's
// `predictProxyAddress` view so we can cross-check the prediction in JS.
function predictProxyOffChain(factoryAddr: string, burnerEOA: string): string {
  const initCode = ethers.concat([
    BurnerProxy__factory.bytecode,
    ethers.AbiCoder.defaultAbiCoder().encode(["address"], [burnerEOA]),
  ]);
  const initCodeHash = ethers.keccak256(initCode);
  const salt = ethers.zeroPadValue(burnerEOA, 32);
  return ethers.getCreate2Address(factoryAddr, salt, initCodeHash);
}

describe("Burner contracts (Registry + Proxy + Factory)", () => {
  let signers: Signers;
  let registry: BurnerRegistry;
  let factory: BurnerProxyFactory;

  before(async () => {
    const ethSigners = await ethers.getSigners();
    // Skip past indices 0..9 — those are used by other test files. See note
    // on the `Signers` type definition above.
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[10],
      bob: ethSigners[11],
      burner: ethSigners[12],
      attacker: ethSigners[13],
      sink: ethSigners[14],
    };
  });

  beforeEach(async () => {
    const registryFactory = (await ethers.getContractFactory(
      "BurnerRegistry",
      signers.deployer,
    )) as BurnerRegistry__factory;
    registry = (await registryFactory.deploy()) as BurnerRegistry;

    const proxyFactoryFactory = (await ethers.getContractFactory(
      "BurnerProxyFactory",
      signers.deployer,
    )) as BurnerProxyFactory__factory;
    factory = (await proxyFactoryFactory.deploy()) as BurnerProxyFactory;
  });

  describe("BurnerRegistry.fundAndRegister", () => {
    it("Should register the burner on first call and emit BurnerRegistered", async () => {
      await expect(registry.connect(signers.alice).fundAndRegister(signers.burner.address))
        .to.emit(registry, "BurnerRegistered")
        .withArgs(signers.burner.address, signers.alice.address);

      expect(await registry.burnerOwner(signers.burner.address)).to.eq(signers.alice.address);
    });

    it("Should revert with AlreadyRegistered when a different wallet tries to claim the same burner", async () => {
      await registry.connect(signers.alice).fundAndRegister(signers.burner.address);

      await expect(
        registry.connect(signers.bob).fundAndRegister(signers.burner.address),
      ).to.be.revertedWithCustomError(registry, "AlreadyRegistered");

      // ownership unchanged
      expect(await registry.burnerOwner(signers.burner.address)).to.eq(signers.alice.address);
    });

    it("Should revert with AlreadyRegistered when the same wallet re-registers the same burner", async () => {
      // Idempotent re-registration is still disallowed: the spec is strictly
      // first-write-wins, period. This guards against accidentally double-paying
      // a top-up forward through `msg.value` on a no-op re-registration.
      await registry.connect(signers.alice).fundAndRegister(signers.burner.address);

      await expect(
        registry.connect(signers.alice).fundAndRegister(signers.burner.address),
      ).to.be.revertedWithCustomError(registry, "AlreadyRegistered");
    });

    it("Should forward msg.value to the burner EOA on first registration", async () => {
      const value = ethers.parseEther("1.5");
      const balanceBefore = await ethers.provider.getBalance(signers.burner.address);

      await registry.connect(signers.alice).fundAndRegister(signers.burner.address, { value });

      const balanceAfter = await ethers.provider.getBalance(signers.burner.address);
      // Delta-only check — `signers.burner` does not pay gas in this tx
      // (`alice` is the sender), so the forwarded amount lands cleanly.
      expect(balanceAfter - balanceBefore).to.eq(value);
    });

    it("Should not forward any value when msg.value is zero (no-op forward branch)", async () => {
      const balanceBefore = await ethers.provider.getBalance(signers.burner.address);
      await registry.connect(signers.alice).fundAndRegister(signers.burner.address);
      const balanceAfter = await ethers.provider.getBalance(signers.burner.address);
      expect(balanceAfter).to.eq(balanceBefore);
    });

    it("Should revert with FundForwardFailed when the burner address rejects ETH", async () => {
      const rejectorFactory = (await ethers.getContractFactory(
        "EthRejector",
        signers.deployer,
      )) as EthRejector__factory;
      const rejector = (await rejectorFactory.deploy()) as EthRejector;
      const rejectorAddr = await rejector.getAddress();

      await expect(
        registry.connect(signers.alice).fundAndRegister(rejectorAddr, {
          value: ethers.parseEther("1"),
        }),
      ).to.be.revertedWithCustomError(registry, "FundForwardFailed");

      // CRITICAL: the registry must NOT persist the mapping when the forward
      // fails. Because the revert unwinds storage along with everything else,
      // a subsequent (well-formed) registration of that same address by the
      // legitimate owner must still be possible. Otherwise an attacker could
      // grief any contract-shaped EOA address by pre-claiming it.
      expect(await registry.burnerOwner(rejectorAddr)).to.eq(ethers.ZeroAddress);
    });
  });

  describe("BurnerProxyFactory CREATE2 deployment", () => {
    it("Should deploy a proxy at the predicted CREATE2 address", async () => {
      const factoryAddr = await factory.getAddress();
      const predictedOnChain = await factory.predictProxyAddress(signers.burner.address);
      const predictedOffChain = predictProxyOffChain(factoryAddr, signers.burner.address);

      // Internal sanity: the contract's own view matches an independent JS
      // computation of CREATE2. If these disagree, both views are suspect.
      expect(predictedOnChain).to.eq(predictedOffChain);

      const tx = await factory.connect(signers.alice).deployProxy(signers.burner.address);
      await expect(tx)
        .to.emit(factory, "BurnerProxyDeployed")
        .withArgs(signers.burner.address, predictedOnChain);

      // Address actually carries code now.
      const code = await ethers.provider.getCode(predictedOnChain);
      expect(code).to.not.eq("0x");

      const proxy = (await ethers.getContractAt(
        "BurnerProxy",
        predictedOnChain,
        signers.burner,
      )) as BurnerProxy;
      expect(await proxy.burner()).to.eq(signers.burner.address);
    });

    it("Should produce the same address regardless of which wallet calls deployProxy (permissionless determinism)", async () => {
      // The proxy's `burner` is sealed by the salt → init-code hash. The
      // calling wallet does not enter the CREATE2 address formula, so a third
      // party deploying ahead of the legitimate owner cannot shift the address
      // OR bind a different burner. This is the property that protects the
      // cross-device recovery invariant.
      const predictedForBurner = await factory.predictProxyAddress(signers.burner.address);

      await factory.connect(signers.attacker).deployProxy(signers.burner.address);

      const code = await ethers.provider.getCode(predictedForBurner);
      expect(code).to.not.eq("0x");

      const proxy = (await ethers.getContractAt(
        "BurnerProxy",
        predictedForBurner,
      )) as BurnerProxy;
      // Critical: even though `attacker` deployed it, the `burner` slot points
      // at the canonical burner EOA, so only the canonical burner can use it.
      expect(await proxy.burner()).to.eq(signers.burner.address);
    });

    it("Should revert with DeployFailed on a second deploy attempt for the same burner", async () => {
      await factory.connect(signers.alice).deployProxy(signers.burner.address);

      await expect(
        factory.connect(signers.alice).deployProxy(signers.burner.address),
      ).to.be.revertedWithCustomError(factory, "DeployFailed");
    });
  });

  describe("BurnerProxy.executeBatch", () => {
    let proxy: BurnerProxy;
    let proxyAddr: string;

    beforeEach(async () => {
      await factory.connect(signers.alice).deployProxy(signers.burner.address);
      proxyAddr = await factory.predictProxyAddress(signers.burner.address);
      proxy = (await ethers.getContractAt(
        "BurnerProxy",
        proxyAddr,
        signers.burner,
      )) as BurnerProxy;
    });

    it("Should revert with NotBurner when called by anyone other than the burner", async () => {
      await expect(
        proxy.connect(signers.alice).executeBatch([]),
      ).to.be.revertedWithCustomError(proxy, "NotBurner");

      await expect(
        proxy.connect(signers.attacker).executeBatch([]),
      ).to.be.revertedWithCustomError(proxy, "NotBurner");
    });

    it("Should execute a batch of value transfers from the burner", async () => {
      // Use delta checks against fresh recipients to avoid any cross-suite
      // state contamination. `signers.sink` is reserved for this purpose.
      const sinkBefore = await ethers.provider.getBalance(signers.sink.address);
      const bobBefore = await ethers.provider.getBalance(signers.bob.address);

      const amountSink = ethers.parseEther("0.5");
      const amountBob = ethers.parseEther("0.25");
      const total = amountSink + amountBob;

      await proxy.connect(signers.burner).executeBatch(
        [
          { to: signers.sink.address, value: amountSink, data: "0x" },
          { to: signers.bob.address, value: amountBob, data: "0x" },
        ],
        { value: total },
      );

      // bob does not pay gas here (burner pays), so the delta is exact.
      expect((await ethers.provider.getBalance(signers.sink.address)) - sinkBefore).to.eq(
        amountSink,
      );
      expect((await ethers.provider.getBalance(signers.bob.address)) - bobBefore).to.eq(amountBob);
    });

    it("Should bubble up the inner revert when any sub-call fails", async () => {
      const rejectorFactory = (await ethers.getContractFactory(
        "EthRejector",
        signers.deployer,
      )) as EthRejector__factory;
      const rejector = (await rejectorFactory.deploy()) as EthRejector;
      const rejectorAddr = await rejector.getAddress();

      // Sending ETH to the rejector reverts with `RejectsEth()` inside the
      // sub-call. The proxy's assembly `revert(add(ret, 32), mload(ret))` must
      // forward those bytes unchanged so the wallet sees the inner reason.
      await expect(
        proxy.connect(signers.burner).executeBatch(
          [{ to: rejectorAddr, value: ethers.parseEther("0.1"), data: "0x" }],
          { value: ethers.parseEther("0.1") },
        ),
      ).to.be.revertedWithCustomError(rejector, "RejectsEth");
    });

    it("Should accept plain ETH transfers via receive()", async () => {
      const balanceBefore = await ethers.provider.getBalance(proxyAddr);
      await signers.burner.sendTransaction({
        to: proxyAddr,
        value: ethers.parseEther("0.3"),
      });
      const balanceAfter = await ethers.provider.getBalance(proxyAddr);
      expect(balanceAfter - balanceBefore).to.eq(ethers.parseEther("0.3"));
    });

    it("Should reject reentrant calls back into executeBatch from a malicious sub-call target", async () => {
      const attackerFactory = (await ethers.getContractFactory(
        "ReentrancyAttacker",
        signers.deployer,
      )) as ReentrancyAttacker__factory;
      const attackerContract = (await attackerFactory.deploy(proxyAddr)) as ReentrancyAttacker;
      const attackerAddr = await attackerContract.getAddress();

      // When the burner calls `executeBatch([attacker.attack()])`, the
      // attacker re-enters `proxy.executeBatch(...)` but as `msg.sender ==
      // attackerAddr`, which fails the `NotBurner` check. The proxy bubbles
      // up `NotBurner`, the outer `executeBatch` reverts, and no state
      // corruption is possible because the proxy holds no mutable state.
      const attackCalldata = attackerContract.interface.encodeFunctionData("attack");

      await expect(
        proxy
          .connect(signers.burner)
          .executeBatch([{ to: attackerAddr, value: 0n, data: attackCalldata }]),
      ).to.be.revertedWithCustomError(proxy, "NotBurner");

      // entryCount was incremented inside `attack` before the reentry attempt,
      // but the outer revert unwinds all state, so the persistent value must
      // still be zero.
      expect(await attackerContract.entryCount()).to.eq(0n);
    });

    it("Should reject reentrant access from a different burner's proxy through a misbehaving target (cross-burner isolation)", async () => {
      // Deploy a second burner's proxy and have one burner attempt to invoke
      // the OTHER burner's executeBatch through a sub-call. The other proxy
      // should reject with NotBurner because its `burner` slot is sealed.
      const otherBurner = signers.attacker;
      await factory.connect(signers.alice).deployProxy(otherBurner.address);
      const otherProxyAddr = await factory.predictProxyAddress(otherBurner.address);
      const otherProxy = (await ethers.getContractAt(
        "BurnerProxy",
        otherProxyAddr,
      )) as BurnerProxy;

      const callData = otherProxy.interface.encodeFunctionData("executeBatch", [[]]);

      await expect(
        proxy
          .connect(signers.burner)
          .executeBatch([{ to: otherProxyAddr, value: 0n, data: callData }]),
      ).to.be.revertedWithCustomError(otherProxy, "NotBurner");
    });
  });

  describe("End-to-end integration: registry + factory + proxy", () => {
    it("Should complete the first-listing shape (fundAndRegister → deploy → executeBatch)", async () => {
      // Approximation of the M12 first-listing flow restricted to the M3
      // contract surface. Validates that the three pieces interlock cleanly
      // without needing FHEListingsGate (M4 adds that).
      const factoryAddr = await factory.getAddress();
      const predictedProxy = await factory.predictProxyAddress(signers.burner.address);

      // Step 1: wallet (alice) funds the burner and registers it.
      const fundingAmount = ethers.parseEther("2");
      await registry
        .connect(signers.alice)
        .fundAndRegister(signers.burner.address, { value: fundingAmount });

      expect(await registry.burnerOwner(signers.burner.address)).to.eq(signers.alice.address);
      expect(await ethers.provider.getBalance(signers.burner.address)).to.be.greaterThan(
        fundingAmount - ethers.parseEther("0.001"),
      );

      // Step 2: burner-signed CREATE2 deployment of its proxy through the
      // factory.
      await factory.connect(signers.burner).deployProxy(signers.burner.address);
      const code = await ethers.provider.getCode(predictedProxy);
      expect(code).to.not.eq("0x");

      // Step 3: burner-signed executeBatch that forwards value out of the
      // proxy (stand-in for `[turboTopUp, createListing]`).
      const sinkBefore = await ethers.provider.getBalance(signers.sink.address);
      const proxy = (await ethers.getContractAt(
        "BurnerProxy",
        predictedProxy,
        signers.burner,
      )) as BurnerProxy;
      const payload = ethers.parseEther("0.4");

      await proxy
        .connect(signers.burner)
        .executeBatch([{ to: signers.sink.address, value: payload, data: "0x" }], {
          value: payload,
        });

      expect((await ethers.provider.getBalance(signers.sink.address)) - sinkBefore).to.eq(payload);
      // factoryAddr is asserted not to receive ETH along the path.
      expect(await ethers.provider.getBalance(factoryAddr)).to.eq(0n);
    });
  });
});
