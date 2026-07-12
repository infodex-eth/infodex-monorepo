import {
  DoublyLinkedListingsLib__factory,
  MockDoublyLinkedListings,
  MockDoublyLinkedListings__factory,
} from "../types";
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
    // M22.2c: DoublyLinkedListingsLib is now an external (delegatecall-linked)
    // library, so the Mock that calls its now-`public` functions must be linked
    // against a deployed instance of the lib.
    const listingsLib = await (await ethers.getContractFactory("DoublyLinkedListingsLib")).deploy();
    const factory = (await ethers.getContractFactory("MockDoublyLinkedListings", {
      libraries: { DoublyLinkedListingsLib: await listingsLib.getAddress() },
    })) as MockDoublyLinkedListings__factory;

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

      // SR3 — under-staked-active sentinel at index 3.
      const underStakedSentinel = await getNode(3);
      expect(underStakedSentinel.next).to.equal(3n);
      expect(underStakedSentinel.prev).to.equal(3n);
      expect(underStakedSentinel.isInserted).to.be.true;
      expect(underStakedSentinel.listId).to.equal(3);
    });
  });

  describe("Insertions", () => {
    it("should append a single node correctly", async () => {
      await doublyLinkedListingsContract.appendNode(10);

      const node = await getNode(14);
      expect(node.next).to.equal(0n);
      expect(node.prev).to.equal(0n);
      expect(node.isInserted).to.be.true;
      expect(node.listId).to.equal(0);

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(14n);
      expect(unsoldSentinel.prev).to.equal(14n);
    });

    it("should append multiple nodes correctly", async () => {
      // listingIdx → nodeIdx mapping is listingIdx + 4 post-SR3.
      await doublyLinkedListingsContract.appendNode(10); // 14
      await doublyLinkedListingsContract.appendNode(20); // 24
      await doublyLinkedListingsContract.appendNode(30); // 34

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(14n);
      expect(unsoldSentinel.prev).to.equal(34n);

      const node14 = await getNode(14);
      expect(node14.next).to.equal(24n);
      expect(node14.prev).to.equal(0n);

      const node24 = await getNode(24);
      expect(node24.next).to.equal(34n);
      expect(node24.prev).to.equal(14n);

      const node34 = await getNode(34);
      expect(node34.next).to.equal(0n);
      expect(node34.prev).to.equal(24n);
    });

    it("should revert when appending an already existing node", async () => {
      await doublyLinkedListingsContract.appendNode(5);
      await expect(doublyLinkedListingsContract.appendNode(5)).to.be.revertedWithCustomError(
        DoublyLinkedListingsLib__factory.connect(
          doublyLinkedListingsContractAddress,
          signers.deployer,
        ),
        "ListingNodeAlreadyExists",
      );
    });
  });

  describe("Deletions", () => {
    beforeEach(async () => {
      await doublyLinkedListingsContract.appendNode(10); // 14
      await doublyLinkedListingsContract.appendNode(20); // 24
      await doublyLinkedListingsContract.appendNode(30); // 34
    });

    it("should remove the head node correctly", async () => {
      await doublyLinkedListingsContract.removeNode(10); // removes 14

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(24n);
      expect(unsoldSentinel.prev).to.equal(34n);

      const node24 = await getNode(24);
      expect(node24.prev).to.equal(0n);

      const soldSentinel = await getNode(1);
      expect(soldSentinel.next).to.equal(14n);
      expect(soldSentinel.prev).to.equal(14n);

      const node14 = await getNode(14);
      expect(node14.next).to.equal(1n);
      expect(node14.prev).to.equal(1n);
      expect(node14.listId).to.equal(1);
    });

    it("should remove the middle node correctly", async () => {
      await doublyLinkedListingsContract.removeNode(20); // removes 24

      const node14 = await getNode(14);
      expect(node14.next).to.equal(34n);

      const node34 = await getNode(34);
      expect(node34.prev).to.equal(14n);

      const node24 = await getNode(24);
      expect(node24.listId).to.equal(1);
      expect(node24.next).to.equal(1n);
      expect(node24.prev).to.equal(1n);
    });

    it("should remove the tail node correctly", async () => {
      await doublyLinkedListingsContract.removeNode(30); // removes 34

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.prev).to.equal(24n);

      const node24 = await getNode(24);
      expect(node24.next).to.equal(0n);

      const node34 = await getNode(34);
      expect(node34.listId).to.equal(1);
      expect(node34.next).to.equal(1n);
      expect(node34.prev).to.equal(1n);
    });

    it("should correctly handle removing all elements", async () => {
      await doublyLinkedListingsContract.removeNode(20);
      await doublyLinkedListingsContract.removeNode(10);
      await doublyLinkedListingsContract.removeNode(30);

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(0n);
      expect(unsoldSentinel.prev).to.equal(0n);

      const soldSentinel = await getNode(1);
      expect(soldSentinel.next).to.equal(24n);
      expect(soldSentinel.prev).to.equal(34n);

      const node24 = await getNode(24);
      expect(node24.next).to.equal(14n);
      expect(node24.prev).to.equal(1n);

      const node14 = await getNode(14);
      expect(node14.next).to.equal(34n);
      expect(node14.prev).to.equal(24n);

      const node34 = await getNode(34);
      expect(node34.next).to.equal(1n);
      expect(node34.prev).to.equal(14n);
    });

    it("should revert when removing a non-existent node", async () => {
      await expect(doublyLinkedListingsContract.removeNode(40)).to.be.revertedWithCustomError(
        DoublyLinkedListingsLib__factory.connect(
          doublyLinkedListingsContractAddress,
          signers.deployer,
        ),
        "ListingNodeHasntBeenInserted",
      );
    });
  });

  describe("Edge Cases and Complex Operations", () => {
    it("should allow appending and removing valid listingIdx 0 and 1", async () => {
      await doublyLinkedListingsContract.appendNode(0);
      await doublyLinkedListingsContract.appendNode(1);

      const node4 = await getNode(4);
      expect(node4.isInserted).to.be.true;

      const node5 = await getNode(5);
      expect(node5.isInserted).to.be.true;

      await doublyLinkedListingsContract.removeNode(0);
      const updatedNode4 = await getNode(4);
      expect(updatedNode4.listId).to.equal(1);

      await doublyLinkedListingsContract.removeNode(1);
      const updatedNode5 = await getNode(5);
      expect(updatedNode5.listId).to.equal(1);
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

      // listingIdx → nodeIdx is +4 post-SR3.
      const expectedUnsold = [16, 18, 20, 21].map((x) => BigInt(x));
      let currentUnsold = (await getNode(0)).next;
      for (const expected of expectedUnsold) {
        expect(currentUnsold).to.equal(expected);
        currentUnsold = (await getNode(currentUnsold)).next;
      }
      expect(currentUnsold).to.equal(0n);

      const expectedSold = [15, 17, 14, 19].map((x) => BigInt(x));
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
        expect(currentUnsold).to.equal(BigInt(i + 4));
        currentUnsold = (await getNode(currentUnsold)).next;
      }
      expect(currentUnsold).to.equal(0n);

      let currentSold = (await getNode(1)).next;
      for (let i = 100; i <= 110; i += 2) {
        expect(currentSold).to.equal(BigInt(i + 4));
        currentSold = (await getNode(currentSold)).next;
      }
      expect(currentSold).to.equal(1n);
    });

    it("should revert on overflow when appending very large listingIdx", async () => {
      const maxUint64 = 18446744073709551615n;
      // unchecked { max + 4 } wraps to 3, which is the UNDERSTAKED sentinel.
      // The sentinel is `isInserted: true`, so the append safely reverts.
      await expect(doublyLinkedListingsContract.appendNode(maxUint64)).to.be.reverted;
    });
  });

  describe("SR3 — Under-staked sentinel (STAKE_REDESIGN_SPEC.md §3.4)", () => {
    it("appendToUnderStaked routes to sentinel 3 with listId == 3", async () => {
      await doublyLinkedListingsContract.appendUnderStakedNode(10);

      const node = await getNode(14);
      expect(node.isInserted).to.be.true;
      expect(node.listId).to.equal(3);
      expect(node.next).to.equal(3n);
      expect(node.prev).to.equal(3n);

      const underStakedSentinel = await getNode(3);
      expect(underStakedSentinel.next).to.equal(14n);
      expect(underStakedSentinel.prev).to.equal(14n);
    });

    it("appendToUnderStaked does not affect the unsold list", async () => {
      await doublyLinkedListingsContract.appendNode(0); // sentinel 0
      await doublyLinkedListingsContract.appendUnderStakedNode(1); // sentinel 3
      await doublyLinkedListingsContract.appendNode(2); // sentinel 0

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(4n);
      expect(unsoldSentinel.prev).to.equal(6n);

      const underStakedSentinel = await getNode(3);
      expect(underStakedSentinel.next).to.equal(5n);
      expect(underStakedSentinel.prev).to.equal(5n);

      const underStakedNode = await getNode(5);
      expect(underStakedNode.listId).to.equal(3);
    });

    it("appendToUnderStaked reverts when node already exists", async () => {
      await doublyLinkedListingsContract.appendUnderStakedNode(7);
      await expect(
        doublyLinkedListingsContract.appendUnderStakedNode(7),
      ).to.be.revertedWithCustomError(
        DoublyLinkedListingsLib__factory.connect(
          doublyLinkedListingsContractAddress,
          signers.deployer,
        ),
        "ListingNodeAlreadyExists",
      );
    });

    it("moveToFullyStaked promotes from under-staked to unsold", async () => {
      await doublyLinkedListingsContract.appendUnderStakedNode(10);
      await doublyLinkedListingsContract.promoteNode(10);

      const node = await getNode(14);
      expect(node.listId).to.equal(0);
      expect(node.next).to.equal(0n);
      expect(node.prev).to.equal(0n);

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(14n);
      expect(unsoldSentinel.prev).to.equal(14n);

      const underStakedSentinel = await getNode(3);
      expect(underStakedSentinel.next).to.equal(3n);
      expect(underStakedSentinel.prev).to.equal(3n);
    });

    it("moveToFullyStaked reverts on a node that is not under-staked", async () => {
      // listingIdx 0 lives in the unsold sentinel (listId == 0).
      await doublyLinkedListingsContract.appendNode(0);
      await expect(doublyLinkedListingsContract.promoteNode(0)).to.be.revertedWithCustomError(
        DoublyLinkedListingsLib__factory.connect(
          doublyLinkedListingsContractAddress,
          signers.deployer,
        ),
        "ListingNodeWrongList",
      );
    });

    it("moveToFullyStaked reverts on a node that was never inserted", async () => {
      await expect(doublyLinkedListingsContract.promoteNode(99)).to.be.revertedWithCustomError(
        DoublyLinkedListingsLib__factory.connect(
          doublyLinkedListingsContractAddress,
          signers.deployer,
        ),
        "ListingNodeHasntBeenInserted",
      );
    });

    it("moveToSold accepts an under-staked source", async () => {
      await doublyLinkedListingsContract.appendUnderStakedNode(10);
      await doublyLinkedListingsContract.removeNode(10);

      const node = await getNode(14);
      expect(node.listId).to.equal(1);

      const soldSentinel = await getNode(1);
      expect(soldSentinel.next).to.equal(14n);
      expect(soldSentinel.prev).to.equal(14n);

      const underStakedSentinel = await getNode(3);
      expect(underStakedSentinel.next).to.equal(3n);
      expect(underStakedSentinel.prev).to.equal(3n);
    });

    it("moveToDelisted accepts an under-staked source", async () => {
      await doublyLinkedListingsContract.appendUnderStakedNode(10);
      await doublyLinkedListingsContract.delistNode(10);

      const node = await getNode(14);
      expect(node.listId).to.equal(2);

      const delistedSentinel = await getNode(2);
      expect(delistedSentinel.next).to.equal(14n);
      expect(delistedSentinel.prev).to.equal(14n);

      const underStakedSentinel = await getNode(3);
      expect(underStakedSentinel.next).to.equal(3n);
      expect(underStakedSentinel.prev).to.equal(3n);
    });

    it("moveToUnderStaked demotes from unsold to under-staked", async () => {
      await doublyLinkedListingsContract.appendNode(10);
      await doublyLinkedListingsContract.demoteNode(10);

      const node = await getNode(14);
      expect(node.listId).to.equal(3);
      expect(node.next).to.equal(3n);
      expect(node.prev).to.equal(3n);

      const underStakedSentinel = await getNode(3);
      expect(underStakedSentinel.next).to.equal(14n);
      expect(underStakedSentinel.prev).to.equal(14n);

      const unsoldSentinel = await getNode(0);
      expect(unsoldSentinel.next).to.equal(0n);
      expect(unsoldSentinel.prev).to.equal(0n);
    });

    it("moveToUnderStaked demotes a middle node and re-links the unsold list", async () => {
      await doublyLinkedListingsContract.appendNode(10); // 14
      await doublyLinkedListingsContract.appendNode(20); // 24
      await doublyLinkedListingsContract.appendNode(30); // 34
      await doublyLinkedListingsContract.demoteNode(20);

      // Unsold neighbours re-link across the removed middle node.
      const node14 = await getNode(14);
      expect(node14.next).to.equal(34n);
      const node34 = await getNode(34);
      expect(node34.prev).to.equal(14n);

      // Demoted node sits at the under-staked tail.
      const node24 = await getNode(24);
      expect(node24.listId).to.equal(3);
      expect(node24.next).to.equal(3n);
      expect(node24.prev).to.equal(3n);
      const underStakedSentinel = await getNode(3);
      expect(underStakedSentinel.next).to.equal(24n);
      expect(underStakedSentinel.prev).to.equal(24n);
    });

    it("moveToUnderStaked is the strict inverse of moveToFullyStaked (round-trip + counters)", async () => {
      await doublyLinkedListingsContract.appendNode(10);
      expect(await doublyLinkedListingsContract.sentinelLength(0)).to.equal(1n);
      expect(await doublyLinkedListingsContract.sentinelLength(3)).to.equal(0n);

      await doublyLinkedListingsContract.demoteNode(10);
      expect(await doublyLinkedListingsContract.sentinelLength(0)).to.equal(0n);
      expect(await doublyLinkedListingsContract.sentinelLength(3)).to.equal(1n);

      await doublyLinkedListingsContract.promoteNode(10);
      expect(await doublyLinkedListingsContract.sentinelLength(0)).to.equal(1n);
      expect(await doublyLinkedListingsContract.sentinelLength(3)).to.equal(0n);

      const node = await getNode(14);
      expect(node.listId).to.equal(0);
    });

    it("moveToUnderStaked reverts on a node already under-staked", async () => {
      await doublyLinkedListingsContract.appendUnderStakedNode(0);
      await expect(doublyLinkedListingsContract.demoteNode(0)).to.be.revertedWithCustomError(
        DoublyLinkedListingsLib__factory.connect(
          doublyLinkedListingsContractAddress,
          signers.deployer,
        ),
        "ListingNodeWrongList",
      );
    });

    it("moveToUnderStaked reverts on a sold node", async () => {
      await doublyLinkedListingsContract.appendNode(0);
      await doublyLinkedListingsContract.removeNode(0); // → sold (listId 1)
      await expect(doublyLinkedListingsContract.demoteNode(0)).to.be.revertedWithCustomError(
        DoublyLinkedListingsLib__factory.connect(
          doublyLinkedListingsContractAddress,
          signers.deployer,
        ),
        "ListingNodeWrongList",
      );
    });

    it("moveToUnderStaked reverts on a delisted node", async () => {
      await doublyLinkedListingsContract.appendNode(0);
      await doublyLinkedListingsContract.delistNode(0); // → delisted (listId 2)
      await expect(doublyLinkedListingsContract.demoteNode(0)).to.be.revertedWithCustomError(
        DoublyLinkedListingsLib__factory.connect(
          doublyLinkedListingsContractAddress,
          signers.deployer,
        ),
        "ListingNodeWrongList",
      );
    });

    it("moveToUnderStaked reverts on a node that was never inserted", async () => {
      await expect(doublyLinkedListingsContract.demoteNode(99)).to.be.revertedWithCustomError(
        DoublyLinkedListingsLib__factory.connect(
          doublyLinkedListingsContractAddress,
          signers.deployer,
        ),
        "ListingNodeHasntBeenInserted",
      );
    });
  });

  describe("M24.6 (S3) — sentinelLengths vs cursor-walk invariant", () => {
    // Count a sentinel's list by walking `next` until we loop back to it.
    async function walkLen(sentinel: number): Promise<bigint> {
      let count = 0n;
      let curr = (await getNode(sentinel)).next;
      while (curr !== BigInt(sentinel)) {
        count++;
        curr = (await getNode(curr)).next;
      }
      return count;
    }

    // The O(1) counter must agree with a full cursor walk for every sentinel.
    async function assertInvariant() {
      for (let listId = 0; listId < 4; listId++) {
        expect(await doublyLinkedListingsContract.sentinelLength(listId)).to.equal(
          await walkLen(listId),
        );
      }
    }

    it("each counter equals a cursor walk after every mutation kind", async () => {
      // Empty lists: all four counters are 0 and agree with the walk.
      await assertInvariant();
      for (let listId = 0; listId < 4; listId++) {
        expect(await doublyLinkedListingsContract.sentinelLength(listId)).to.equal(0n);
      }

      // append-unsold ([0]++)
      await doublyLinkedListingsContract.appendNode(10);
      await doublyLinkedListingsContract.appendNode(20);
      await assertInvariant();

      // append-under-staked ([3]++)
      await doublyLinkedListingsContract.appendUnderStakedNode(30);
      await doublyLinkedListingsContract.appendUnderStakedNode(40);
      await assertInvariant();

      // move-to-sold from the unsold sentinel (src 0: [0]--, [1]++)
      await doublyLinkedListingsContract.removeNode(10);
      await assertInvariant();

      // move-to-sold from the under-staked sentinel (src 3: [3]--, [1]++)
      await doublyLinkedListingsContract.removeNode(30);
      await assertInvariant();

      // move-to-delisted from the unsold sentinel (src 0: [0]--, [2]++)
      await doublyLinkedListingsContract.delistNode(20);
      await assertInvariant();

      // move-to-delisted from the under-staked sentinel (src 3: [3]--, [2]++)
      await doublyLinkedListingsContract.delistNode(40);
      await assertInvariant();

      // promote-to-fully-staked ([3]--, [0]++)
      await doublyLinkedListingsContract.appendUnderStakedNode(50);
      await assertInvariant();
      await doublyLinkedListingsContract.promoteNode(50);
      await assertInvariant();

      // demote-to-under-staked ([0]--, [3]++), then promote back
      await doublyLinkedListingsContract.demoteNode(50);
      await assertInvariant();
      await doublyLinkedListingsContract.promoteNode(50);
      await assertInvariant();

      // Final tally: 1 unsold (the promoted 50), 2 sold, 2 delisted, 0 under-staked.
      expect(await doublyLinkedListingsContract.sentinelLength(0)).to.equal(1n);
      expect(await doublyLinkedListingsContract.sentinelLength(1)).to.equal(2n);
      expect(await doublyLinkedListingsContract.sentinelLength(2)).to.equal(2n);
      expect(await doublyLinkedListingsContract.sentinelLength(3)).to.equal(0n);
    });

    it("sentinelLength reverts SentinelIdxOOB for listId >= 4", async () => {
      await expect(doublyLinkedListingsContract.sentinelLength(4)).to.be.revertedWithCustomError(
        DoublyLinkedListingsLib__factory.connect(
          doublyLinkedListingsContractAddress,
          signers.deployer,
        ),
        "SentinelIdxOOB",
      );
    });
  });
});
