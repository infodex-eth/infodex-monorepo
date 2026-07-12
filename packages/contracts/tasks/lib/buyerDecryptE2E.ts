import { FhevmType } from "@fhevm/hardhat-plugin";
import type { Wallet } from "ethers";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { FHEListingsGate } from "../../types";
import { ensureBalanceForCall } from "./court";
import { parseEventArg, sleep } from "./lifecycle";
import { decryptPrivate } from "./publish/aes";
import { stripFileHeader } from "./publish/fileMetadata";

/// Full buyer-side decrypt E2E — the assertion the placeholder seeds never
/// made: after a real purchase, the buyer wallet must be able to recover the
/// AES key through the Zama relayer (`userDecrypt` of the on-chain `keyCt`),
/// fetch `private.enc` from Arweave, AES-GCM-decrypt it, strip the IDXF
/// header, and land on the EXACT private payload the fixture pins.
///
/// Mirrors the frontend buyer flow (`src/lib/publish/recover-content.ts` +
/// `fhe-recover.ts`) on the task side via `hre.fhevm.userDecryptEuint`
/// (verified to route through the real relayer instance on Sepolia), with
/// the plugin's low-level `generateKeypair`/`createEIP712`/`userDecrypt`
/// as fallback.

const BUY_GAS_BUDGET = 600_000n;
const ACCESS_GAS_BUDGET = 400_000n;

/// Serve-by-id gateways for freshly-uploaded items, fastest-first:
/// turbo-gateway.com resolves fresh Turbo uploads in seconds; arweave.net
/// `/raw/` is the always-on fallback (may lag minutes on fresh items).
const SERVE_BY_ID_GATEWAYS = ["https://turbo-gateway.com", "https://arweave.net"];
const FETCH_ATTEMPTS = 10;
const FETCH_BACKOFF_MS = 6_000;

export interface ExpectedPrivateFile {
  aesKeyHex: string;
  ivHex: string;
  fileName: string;
  contentType: string;
  /** The exact plaintext file bytes (base64) from the fixture. */
  fileBase64: string;
}

/// Buy `listingIdx` from `buyer` (plain EOA). `minCoverageWei` defaults to 0
/// (no coverage reservation — the M-COVER floor is opt-in and reserves
/// EXACTLY the demanded amount). The buy value is padded 1% over the live
/// quote — a Chainlink price tick between the read and the tx would
/// otherwise revert `InsufficientFunds`; any excess refunds in-tx.
export async function buyListingAsBuyer(
  hre: HardhatRuntimeEnvironment,
  gate: FHEListingsGate,
  gateAddr: string,
  listingIdx: bigint,
  buyer: Wallet,
  minCoverageWei = 0n,
): Promise<{ escrowId: bigint; boughtAtBlock: number }> {
  const { ethers } = hre;
  const [deployer] = await ethers.getSigners();
  const listing = await gate.getListing(listingIdx);
  const ethPriceUsd8Dec = await gate.currentEthPriceUsd8Dec();
  const weiPerCent = 10n ** 24n / ethPriceUsd8Dec;
  const costWei = BigInt(listing.priceCentsUSD) * weiPerCent;
  const paddedValue = (costWei * 101n) / 100n;

  await ensureBalanceForCall(
    hre,
    deployer,
    buyer.address,
    paddedValue,
    BUY_GAS_BUDGET,
    "buyer wallet",
  );
  console.log(
    `   buying listing ${listingIdx} for ~${ethers.formatEther(costWei)} ETH (buyer ${buyer.address})...`,
  );
  const receipt = await (
    await gate.connect(buyer).buyListing(listingIdx, minCoverageWei, { value: paddedValue })
  ).wait();
  const escrowId = parseEventArg(
    gate.interface,
    receipt!.logs,
    gateAddr,
    "CopyPurchased",
    "escrowId",
  );
  console.log(`   escrow ${escrowId} opened`);
  return { escrowId, boughtAtBlock: receipt!.blockNumber };
}

/// Safe/Hard finality listings don't grant the buyer FHE ACL at buy — wait
/// out the finality delta then call `allowBuyerToAccess` from the buyer.
/// SoftFinality (0) is a no-op (ACL granted inside `buyListing`).
export async function ensureBuyerAccess(
  hre: HardhatRuntimeEnvironment,
  gate: FHEListingsGate,
  listingIdx: bigint,
  buyer: Wallet,
  releaseStrategy: number,
  boughtAtBlock: number,
): Promise<void> {
  if (releaseStrategy === 0) return;
  const { ethers } = hre;
  const [deployer] = await ethers.getSigners();
  const delta = releaseStrategy === 1 ? 4 : 64;
  const target = boughtAtBlock + delta;
  for (;;) {
    const current = await ethers.provider.getBlockNumber();
    if (current > target) break;
    console.log(`   waiting for finality (block ${current}/${target + 1})...`);
    await sleep(12_000);
  }
  await ensureBalanceForCall(hre, deployer, buyer.address, 0n, ACCESS_GAS_BUDGET, "buyer wallet");
  console.log("   allowBuyerToAccess (finality satisfied)...");
  await (await gate.connect(buyer).allowBuyerToAccess(listingIdx)).wait();
}

/// Normalise a userDecrypt result to the 16-byte AES key (mirrors the
/// frontend's `decryptResultToKey16`).
function decryptResultToKey16(clear: bigint): Uint8Array {
  const hex = clear.toString(16).padStart(32, "0");
  if (hex.length > 32) throw new Error(`userDecrypt result exceeds 128 bits: 0x${hex}`);
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

/// Recover the AES key from the on-chain `keyCt` handle as the buyer.
/// Primary: the plugin's typed helper. Fallback: the low-level
/// keypair→EIP-712→userDecrypt round-trip (port of fhe-recover.ts).
export async function userDecryptAesKey(
  hre: HardhatRuntimeEnvironment,
  gateAddr: string,
  keyCtHex: string,
  buyer: Wallet,
): Promise<Uint8Array> {
  try {
    const clear = await hre.fhevm.userDecryptEuint(FhevmType.euint128, keyCtHex, gateAddr, buyer);
    return decryptResultToKey16(clear);
  } catch (error) {
    console.log(
      `   userDecryptEuint failed (${error instanceof Error ? error.message.slice(0, 120) : error}) ` +
        "— trying the low-level relayer round-trip",
    );
  }
  const { publicKey, privateKey } = hre.fhevm.generateKeypair();
  const startTimestamp = Math.floor(Date.now() / 1000);
  const durationDays = 1;
  const eip712 = hre.fhevm.createEIP712(publicKey, [gateAddr], startTimestamp, durationDays);
  const signature = await buyer.signTypedData(
    eip712.domain as Parameters<Wallet["signTypedData"]>[0],
    { UserDecryptRequestVerification: [...eip712.types.UserDecryptRequestVerification] },
    eip712.message as Record<string, unknown>,
  );
  const results = await hre.fhevm.userDecrypt(
    [{ handle: keyCtHex, contractAddress: gateAddr }],
    privateKey,
    publicKey,
    signature,
    [gateAddr],
    buyer.address,
    startTimestamp,
    durationDays,
  );
  const clear = results[keyCtHex as `0x${string}`];
  if (typeof clear !== "bigint") {
    throw new Error(`low-level userDecrypt returned ${typeof clear} for ${keyCtHex}`);
  }
  return decryptResultToKey16(clear);
}

/// Fetch a manifest child (`private.enc`) by resolving the raw manifest JSON
/// then the child id, racing the serve-by-id gateways with retry/backoff —
/// fresh uploads propagate to arweave.net minutes after turbo-gateway.com.
export async function fetchPrivateEnc(manifestBase64urlId: string): Promise<Uint8Array> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    for (const gateway of SERVE_BY_ID_GATEWAYS) {
      try {
        const manifestResp = await fetch(`${gateway}/raw/${manifestBase64urlId}`, {
          redirect: "follow",
          signal: AbortSignal.timeout(15_000),
        });
        if (!manifestResp.ok) throw new Error(`manifest HTTP ${manifestResp.status}`);
        const manifest = (await manifestResp.json()) as {
          paths?: Record<string, { id?: string }>;
        };
        const childId = manifest.paths?.["private.enc"]?.id;
        if (!childId) throw new Error("manifest has no private.enc path");
        const childResp = await fetch(`${gateway}/raw/${childId}`, {
          redirect: "follow",
          signal: AbortSignal.timeout(15_000),
        });
        if (!childResp.ok) throw new Error(`private.enc HTTP ${childResp.status}`);
        return new Uint8Array(await childResp.arrayBuffer());
      } catch (error) {
        lastError = error;
      }
    }
    if (attempt < FETCH_ATTEMPTS) {
      console.log(
        `   private.enc not served yet (attempt ${attempt}/${FETCH_ATTEMPTS}) — backing off`,
      );
      await sleep(FETCH_BACKOFF_MS);
    }
  }
  throw new Error(`fetchPrivateEnc(${manifestBase64urlId}) failed: ${lastError}`);
}

/// The full buyer-side verification: userDecrypt the AES key (assert it
/// matches the seed run-output), fetch + decrypt `private.enc`, strip the
/// IDXF header, and byte-compare name/MIME/content against the fixture.
/// The caller has already bought (so it can settle the escrow afterwards).
export async function assertBuyerDecryptsListing(
  hre: HardhatRuntimeEnvironment,
  gate: FHEListingsGate,
  gateAddr: string,
  listingIdx: bigint,
  buyer: Wallet,
  manifestBase64urlId: string,
  expected: ExpectedPrivateFile,
): Promise<void> {
  const listing = await gate.getListing(listingIdx);

  console.log("   userDecrypt of the AES key via the relayer...");
  const aesKey = await userDecryptAesKey(hre, gateAddr, listing.keyCt, buyer);
  const aesKeyHex = `0x${Buffer.from(aesKey).toString("hex")}`;
  if (aesKeyHex !== expected.aesKeyHex.toLowerCase()) {
    throw new Error(`recovered AES key ${aesKeyHex} != seeded ${expected.aesKeyHex}`);
  }
  console.log("   AES key matches the seed run-output");

  console.log("   fetching private.enc from Arweave...");
  const blob = await fetchPrivateEnc(manifestBase64urlId);
  const blobIvHex = `0x${Buffer.from(blob.subarray(0, 12)).toString("hex")}`;
  if (blobIvHex !== listing.iv.toLowerCase()) {
    throw new Error(`private.enc IV prefix ${blobIvHex} != on-chain Listing.iv ${listing.iv}`);
  }

  const decrypted = await decryptPrivate({ key: aesKey, blob });
  const recovered = stripFileHeader(decrypted);
  if (recovered.fileName !== expected.fileName) {
    throw new Error(`recovered fileName "${recovered.fileName}" != "${expected.fileName}"`);
  }
  if (recovered.contentType !== expected.contentType) {
    throw new Error(
      `recovered contentType "${recovered.contentType}" != "${expected.contentType}"`,
    );
  }
  const expectedBytes = Buffer.from(expected.fileBase64, "base64");
  if (!Buffer.from(recovered.bytes).equals(expectedBytes)) {
    throw new Error(
      `recovered private file bytes (${recovered.bytes.length} B) differ from the fixture ` +
        `(${expectedBytes.length} B)`,
    );
  }
  console.log(
    `   private file byte-verified: ${recovered.fileName} (${recovered.bytes.length} B, ${recovered.contentType})`,
  );
}
