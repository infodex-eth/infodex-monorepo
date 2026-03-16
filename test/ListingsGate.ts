import { ListingsGate, ListingsGate__factory } from "../types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers } from "hardhat";

enum ListingCopies {
  One = 0,
  N = 1,
  Infinite = 2,
}

type Signers = {
  deployer: HardhatEthersSigner;
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
};

describe("ListingsGate", () => {
  async function deploy() {
    const factory = (await ethers.getContractFactory(
      "ListingsGate",
    )) as ListingsGate__factory;
    const listingsGateContract =
      (await factory.deploy()) as ListingsGate;
    const listingsGateContractAddress =
      await listingsGateContract.getAddress();

    return { listingsGateContract, listingsGateContractAddress };
  }

  let signers: Signers;
  let listingsGateContract: ListingsGate;
  let listingsGateContractAddress: string;

  before(async () => {
    const ethSigners: HardhatEthersSigner[] =
      await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[1],
      bob: ethSigners[2],
    };
  });

  beforeEach(async () => {
    ({ listingsGateContract, listingsGateContractAddress } =
      await deploy());
  });

  it("print everyone's balance", async () => {
    const balance = await ethers.provider.getBalance(
      signers.alice.address,
    );
    console.log("Alices' balance:", ethers.formatEther(balance));
  });

  it("should be deployed", async () => {
    console.log(
      `ListingsGate has been deployed at address ${listingsGateContractAddress}`,
    );
    // Test the deployed address is valid
    expect(ethers.isAddress(listingsGateContractAddress)).to.eq(
      true,
    );
  });

  it("deployer's address should be set", async () => {
    const selfPublisher = await listingsGateContract
      .connect(signers.deployer)
      .getSelfPublisher();

    expect(selfPublisher.selfAddress).to.eq(
      signers.deployer.address,
    );
  });

  it("alice's address shouldn't be set", async () => {
    await expect(
      listingsGateContract
        .connect(signers.alice)
        .getSelfPublisher(),
    ).to.be.revertedWithCustomError(
      listingsGateContract,
      "NotAPublisher",
    );
  });

  it("adding alice twice should fail", async () => {
    const tx = await listingsGateContract
      .connect(signers.alice)
      .addSelfPublisher();
    await tx.wait();

    await expect(
      listingsGateContract
        .connect(signers.alice)
        .addSelfPublisher(),
    ).to.be.revertedWithCustomError(
      listingsGateContract,
      "AlreadyAPublisher",
    );
  });

  it("set and get alice's address", async () => {
    const tx = await listingsGateContract
      .connect(signers.alice)
      .addSelfPublisher();
    await tx.wait();

    const selfPublisher = await listingsGateContract
      .connect(signers.alice)
      .getSelfPublisher();

    expect(selfPublisher.selfAddress).to.eq(signers.alice.address);
  });

  //function createListing(
  //    bytes32 title,
  //    uint64 priceCentsUSD,
  //    ListingCopies copies,
  //    uint64 numCopies
  //)

  it("create listing without funding should fail", async () => {
    const bytesTitle = ethers.encodeBytes32String("Listing title");
    await expect(
      listingsGateContract
        .connect(signers.alice)
        .createListing(bytesTitle, 100_00, ListingCopies.N, 20),
    ).to.revertedWithCustomError(
      listingsGateContract,
      "InsufficientFunds",
    );
  });

  it("create listing then get it", async () => {
    const bytesTitle = ethers.encodeBytes32String("Listing title");
    const tx = await listingsGateContract
      .connect(signers.alice)
      .createListing(bytesTitle, 100_00, ListingCopies.N, 20, {
        value: ethers.parseEther("0.1"),
      });
    const receipt = await tx.wait()!;

    if (receipt) {
      // More reliable: calculate from alice's actual balance change
      const aliceBalanceBefore = await ethers.provider.getBalance(
        signers.alice.address,
        receipt.blockNumber - 1,
      );
      const aliceBalanceAfter = await ethers.provider.getBalance(
        signers.alice.address,
        receipt.blockNumber,
      );

      console.log(
        "Total ETH out of Alice:",
        ethers.formatEther(aliceBalanceBefore - aliceBalanceAfter),
      );
    }

    const listing = await listingsGateContract.listings(0);
    expect(listing).to.deep.eq([
      "0x4c697374696e67207469746c6500000000000000000000000000000000000000",
      "0x21cCad876423Ed228809a8eCbb173809E103485d",
      false,
      1n,
      20n,
      10000n,
    ]);

    const contractBalance = await ethers.provider.getBalance(
      listingsGateContractAddress,
    );
    console.log(
      "Contract balance (in eth):",
      ethers.formatEther(contractBalance),
    );

    const aliceBalance = await ethers.provider.getBalance(
      signers.alice.address,
    );
    console.log(
      "Alice's balance (in eth):",
      ethers.formatEther(aliceBalance),
    );
  });
});
