import { MockDoublyLinkedListings, MockDoublyLinkedListings__factory } from "../types";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers } from "hardhat";

type Signers = {
  deployer: HardhatEthersSigner;
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
};

describe("DoublyLinkedListingsLib (via Mock)", () => {
  async function deploy() {
    const factory = (await ethers.getContractFactory(
      "MockDoublyLinkedListings",
    )) as MockDoublyLinkedListings__factory;

    const doublyLinkedListingsContract = (await factory.deploy()) as MockDoublyLinkedListings;

    const doublyLinkedListingsContractAddress = await doublyLinkedListingsContract.getAddress();

    return {
      doublyLinkedListingsContract,
      doublyLinkedListingsContractAddress,
    };
  }

  let signers: Signers;
  let doublyLinkedListingsContract: MockDoublyLinkedListings;
  let doublyLinkedListingsContractAddress: string;

  before(async () => {
    const ethSigners: HardhatEthersSigner[] = await ethers.getSigners();
    signers = {
      deployer: ethSigners[0],
      alice: ethSigners[1],
      bob: ethSigners[2],
    };
  });

  beforeEach(async () => {
    ({ doublyLinkedListingsContract, doublyLinkedListingsContractAddress } = await deploy());
  });

  // Helper function to decode standard node layout given private state
  async function getNode(listingIdxPlusTwo: number | bigint) {
    const key = BigInt(listingIdxPlusTwo);

    // Standard mapping keccak hash formula for state mapping at slot 0
    // Because DoublyLinkedListingsLib.List is the first variable in the mock, it is at slot 0
    const slot = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [key, 0]),
    );

    const value = await ethers.provider.getStorage(doublyLinkedListingsContractAddress, slot);

    // Normalize safely avoiding 0x0
    const cleanValue = value === "0x" ? "0" : value.slice(2);
    const paddedValue = cleanValue.padStart(64, "0");

    // Solidity packs structs tightly from right to left
    // uint64 next;       // 8 bytes (16 hex chars)
    // uint64 prev;       // 8 bytes (16 hex chars)
    // bool isInserted;   // 1 byte (2 hex chars)
    // uint8 listId;      // 1 byte (2 hex chars)
    const nextHex = paddedValue.slice(64 - 16, 64);
    const prevHex = paddedValue.slice(64 - 32, 64 - 16);
    const isInsertedHex = paddedValue.slice(64 - 34, 64 - 32);
    const listIdHex = paddedValue.slice(64 - 36, 64 - 34);

    return {
      next: BigInt("0x" + nextHex),
      prev: BigInt("0x" + prevHex),
      isInserted: isInsertedHex !== "00",
      listId: parseInt(listIdHex, 16),
    };
  }

  describe("Initialization", () => {
    it("should initialize with correct sentinels", async () => {
      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(0n);
      expect(unsoldSentinel.prev).to.equal(0n);
      expect(unsoldSentinel.isInserted).to.be.true;
      expect(unsoldSentinel.listId).to.equal(0);

      const soldSentinel = await getNode(1);
      expect(soldSentinel.next).to.equal(1n);
      expect(soldSentinel.prev).to.equal(1n);
      expect(soldSentinel.isInserted).to.be.true;
      expect(soldSentinel.listId).to.equal(1);

      const delistedSentinel = await getNode(2);
      expect(delistedSentinel.next).to.equal(2n);
      expect(delistedSentinel.prev).to.equal(2n);
      expect(delistedSentinel.isInserted).to.be.true;
      expect(delistedSentinel.listId).to.equal(2);
    });
  });

  describe("Insertions", () => {
    it("should append a single node correctly", async () => {
      await doublyLinkedListingsContract.appendNode(10);

      const node = await getNode(13);
      expect(node.next).to.equal(0n);
      expect(node.prev).to.equal(0n);
      expect(node.isInserted).to.be.true;
      expect(node.listId).to.equal(0);

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(13n);
      expect(unsoldSentinel.prev).to.equal(13n);
    });

    it("should append multiple nodes correctly", async () => {
      await doublyLinkedListingsContract.appendNode(10); // 12
      await doublyLinkedListingsContract.appendNode(20); // 22
      await doublyLinkedListingsContract.appendNode(30); // 32

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(13n);
      expect(unsoldSentinel.prev).to.equal(33n);

      const node12 = await getNode(13);
      expect(node12.next).to.equal(23n);
      expect(node12.prev).to.equal(0n);

      const node22 = await getNode(23);
      expect(node22.next).to.equal(33n);
      expect(node22.prev).to.equal(13n);

      const node32 = await getNode(33);
      expect(node32.next).to.equal(0n);
      expect(node32.prev).to.equal(23n);
    });

    it("should revert when appending an already existing node", async () => {
      await doublyLinkedListingsContract.appendNode(5);
      await expect(doublyLinkedListingsContract.appendNode(5)).to.be.revertedWithCustomError(
        doublyLinkedListingsContract,
        "ListingNodeAlreadyExists",
      );
    });
  });

  describe("Deletions", () => {
    beforeEach(async () => {
      await doublyLinkedListingsContract.appendNode(10); // 12
      await doublyLinkedListingsContract.appendNode(20); // 22
      await doublyLinkedListingsContract.appendNode(30); // 32
    });

    it("should remove the head node correctly", async () => {
      await doublyLinkedListingsContract.removeNode(10); // removes 12

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(23n);
      expect(unsoldSentinel.prev).to.equal(33n);

      const node22 = await getNode(23);
      expect(node22.prev).to.equal(0n);

      const soldSentinel = await getNode(1);
      expect(soldSentinel.next).to.equal(13n);
      expect(soldSentinel.prev).to.equal(13n);

      const node12 = await getNode(13);
      expect(node12.next).to.equal(1n);
      expect(node12.prev).to.equal(1n);
      expect(node12.listId).to.equal(1);
    });

    it("should remove the middle node correctly", async () => {
      await doublyLinkedListingsContract.removeNode(20); // removes 22

      const node12 = await getNode(13);
      expect(node12.next).to.equal(33n);

      const node32 = await getNode(33);
      expect(node32.prev).to.equal(13n);

      const node22 = await getNode(23);
      expect(node22.listId).to.equal(1);
      expect(node22.next).to.equal(1n);
      expect(node22.prev).to.equal(1n);
    });

    it("should remove the tail node correctly", async () => {
      await doublyLinkedListingsContract.removeNode(30); // removes 32

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.prev).to.equal(23n);

      const node22 = await getNode(23);
      expect(node22.next).to.equal(0n);

      const node32 = await getNode(33);
      expect(node32.listId).to.equal(1);
      expect(node32.next).to.equal(1n);
      expect(node32.prev).to.equal(1n);
    });

    it("should correctly handle removing all elements", async () => {
      await doublyLinkedListingsContract.removeNode(20);
      await doublyLinkedListingsContract.removeNode(10);
      await doublyLinkedListingsContract.removeNode(30);

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(0n);
      expect(unsoldSentinel.prev).to.equal(0n);

      const soldSentinel = await getNode(1);
      expect(soldSentinel.next).to.equal(23n);
      expect(soldSentinel.prev).to.equal(33n);

      const node22 = await getNode(23);
      expect(node22.next).to.equal(13n);
      expect(node22.prev).to.equal(1n);

      const node12 = await getNode(13);
      expect(node12.next).to.equal(33n);
      expect(node12.prev).to.equal(23n);

      const node32 = await getNode(33);
      expect(node32.next).to.equal(1n);
      expect(node32.prev).to.equal(13n);
    });

    it("should revert when removing a non-existent node", async () => {
      await expect(doublyLinkedListingsContract.removeNode(40)).to.be.revertedWithCustomError(
        doublyLinkedListingsContract,
        "ListingNodeHasntBeenInserted",
      );
    });
  });

  describe("Edge Cases and Complex Operations", () => {
    it("should allow appending and removing valid listingIdx 0 and 1", async () => {
      await doublyLinkedListingsContract.appendNode(0);
      await doublyLinkedListingsContract.appendNode(1);

      const node3 = await getNode(3);
      expect(node3.isInserted).to.be.true;

      const node4 = await getNode(4);
      expect(node4.isInserted).to.be.true;

      await doublyLinkedListingsContract.removeNode(0);
      const updatedNode3 = await getNode(3);
      expect(updatedNode3.listId).to.equal(1);

      await doublyLinkedListingsContract.removeNode(1);
      const updatedNode4 = await getNode(4);
      expect(updatedNode4.listId).to.equal(1);
    });

    it("should handle interleaved insertions and deletions correctly", async () => {
      for (let i = 10; i <= 15; i++) {
        await doublyLinkedListingsContract.appendNode(i);
      }

      await doublyLinkedListingsContract.removeNode(11);
      await doublyLinkedListingsContract.removeNode(13);

      await doublyLinkedListingsContract.appendNode(16);
      await doublyLinkedListingsContract.appendNode(17);

      await doublyLinkedListingsContract.removeNode(10);
      await doublyLinkedListingsContract.removeNode(15);

      const expectedUnsold = [15, 17, 19, 20].map((x) => BigInt(x));
      let currentUnsold = (await getNode(0)).next;
      for (const expected of expectedUnsold) {
        expect(currentUnsold).to.equal(expected);
        currentUnsold = (await getNode(currentUnsold)).next;
      }
      expect(currentUnsold).to.equal(0n);

      const expectedSold = [14, 16, 13, 18].map((x) => BigInt(x));
      let currentSold = (await getNode(1)).next;
      for (const expected of expectedSold) {
        expect(currentSold).to.equal(expected);
        currentSold = (await getNode(currentSold)).next;
      }
      expect(currentSold).to.equal(1n);
    });

    it("many insertions and deletions", async () => {
      for (let i = 100; i <= 110; i++) {
        await doublyLinkedListingsContract.appendNode(i);
      }

      for (let i = 100; i <= 110; i += 2) {
        await doublyLinkedListingsContract.removeNode(i);
      }

      let currentUnsold = (await getNode(0)).next;
      for (let i = 101; i <= 110; i += 2) {
        expect(currentUnsold).to.equal(BigInt(i + 3));
        currentUnsold = (await getNode(currentUnsold)).next;
      }
      expect(currentUnsold).to.equal(0n);

      let currentSold = (await getNode(1)).next;
      for (let i = 100; i <= 110; i += 2) {
        expect(currentSold).to.equal(BigInt(i + 3));
        currentSold = (await getNode(currentSold)).next;
      }
      expect(currentSold).to.equal(1n);
    });

    it("should revert on overflow when appending very large listingIdx", async () => {
      const maxUint64 = 18446744073709551615n;
      // Because unchecked { max + 2 } = 1, and index 1 is the SOLD sentinel which is already 'isInserted: true',
      // this actually wraps around and safely reverts with 'ListingNodeAlreadyExists'
      await expect(doublyLinkedListingsContract.appendNode(maxUint64)).to.be.reverted;
    });
  });
});
