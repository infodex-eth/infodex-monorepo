import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { EthereumSigner } from "@dha-team/arbundles";
import { task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { TaskArguments } from "hardhat/types";
import type { BurnerProxyFactory, BurnerRegistry, FHEListingsGate } from "../types";
import { ensureBalanceForCall } from "./lib/court";
import { computeSnapshots, deployerPublisherProxy, parseEventArg } from "./lib/lifecycle";
import { generateIv, generateKey, encryptPrivate } from "./lib/publish/aes";
import { buildSignedBundle } from "./lib/publish/arweaveBundle";
import { prependFileHeader } from "./lib/publish/fileMetadata";
import { uploadItems } from "./lib/publish/turboUpload";

/**
 * Republishes the demo listings from the committed fixture
 * (`tasks/data/demo-listings.json`, produced by `task:capture-demo-listings`)
 * onto the CURRENT gate deployment — the post-deploy step that keeps the
 * Sepolia demo stack populated with its three canonical listings without
 * manual UI publishing.
 *
 * Unlike `task:seed-listings` (keccak-placeholder manifests, throwaway
 * keys), every listing minted here is REAL end to end:
 *   - fresh AES-128 key + IV; the private payload (IDXF header + file bytes)
 *     is AES-GCM encrypted into `private.enc`;
 *   - the AES key is FHE-encrypted against `(gate, publisherProxy)` — the
 *     on-chain `keyCt` a buyer later `userDecrypt`s;
 *   - the exact captured `public.md` + a fresh `metaEvidence.json` are signed
 *     into a 4-item ANS-104 bundle (the deployer-burner is the ANS-104
 *     signer, mirroring the frontend) and uploaded through Turbo's free tier;
 *   - `createListing` is routed through the deployer's deterministic burner
 *     proxy with the captured title/price/copies/strategy and a fresh
 *     fully-staked `value = courtCost + deterrence` at the live Chainlink
 *     price (snapshots recompute per deployment by design).
 *
 * The run-output (`tasks/data/.demo-seed-output.<network>.json`, gitignored)
 * records the fresh listingIdx / manifestId / AES key per listing — the
 * lifecycle harness reads it for the buyer-decrypt spot-checks. Re-runs are
 * idempotent: if the run-output already points at live listings on the
 * current gate, the task skips (use `--force` to re-mint).
 *
 * Usage:
 *   npx hardhat --network sepolia task:seed-demo-listings
 *   npx hardhat --network sepolia task:seed-demo-listings --only giftcard --force
 *   npx hardhat --network sepolia task:seed-demo-listings --dry-run
 */

const CREATE_GAS_BUDGET = 2_000_000n;

interface FixtureListing {
  key: string;
  onchain: { titleHex: string };
  republish: {
    title: string;
    description: string;
    priceCentsUSD: string;
    copies: number;
    numCopies: string;
    releaseStrategy: number;
    metaEvidenceCopies: number;
    publicMdBase64: string;
    privateFile: { fileName: string; contentType: string; base64: string };
  };
}

interface SeedOutputListing {
  key: string;
  listingIdx: string;
  manifestId: string;
  manifestIdHex: string;
  metaEvidenceURI: string;
  keyCtHex: string;
  ivHex: string;
  aesKeyHex: string;
  priceCentsUSD: string;
  copies: number;
  releaseStrategy: number;
  fileName: string;
  contentType: string;
}

interface SeedOutput {
  gate: string;
  chainId: number;
  seededAtISO: string;
  listings: SeedOutputListing[];
}

export function seedOutputPath(network: string): string {
  return path.resolve(__dirname, `data/.demo-seed-output.${network}.json`);
}

export async function readSeedOutput(network: string): Promise<SeedOutput | undefined> {
  try {
    return JSON.parse(await readFile(seedOutputPath(network), "utf8")) as SeedOutput;
  } catch {
    return undefined;
  }
}

task(
  "task:seed-demo-listings",
  "Republishes the captured demo listings (real Arweave manifests + FHE keys) onto the current gate",
)
  .addOptionalParam("fixture", "Fixture path", "tasks/data/demo-listings.json")
  .addOptionalParam("only", "Seed a single listing by fixture key (giftcard|investment|artwork)")
  .addFlag("force", "Re-mint even when the run-output already points at live listings")
  .addFlag("dryRun", "Build + dedupe-check the bundles but upload nothing and send no txs")
  .setAction(async function (taskArguments: TaskArguments, hre: HardhatRuntimeEnvironment) {
    const { ethers, deployments, fhevm } = hre;
    if (hre.network.name !== "sepolia") {
      throw new Error(
        "task:seed-demo-listings targets Sepolia only (Turbo uploads + the Zama relayer).",
      );
    }
    await fhevm.initializeCLIApi();

    const fixturePath = path.resolve(__dirname, "..", taskArguments.fixture as string);
    const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as {
      listings: FixtureListing[];
    };
    let targets = fixture.listings;
    if (taskArguments.only) {
      targets = targets.filter((l) => l.key === taskArguments.only);
      if (targets.length === 0)
        throw new Error(`--only ${taskArguments.only}: no such fixture key`);
    }

    const gateAddr = (await deployments.get("FHEListingsGate")).address;
    const gate = (await ethers.getContractAt(
      "FHEListingsGate",
      gateAddr,
    )) as unknown as FHEListingsGate;
    const registry = (await ethers.getContractAt(
      "BurnerRegistry",
      (await deployments.get("BurnerRegistry")).address,
    )) as unknown as BurnerRegistry;
    const factory = (await ethers.getContractAt(
      "BurnerProxyFactory",
      (await deployments.get("BurnerProxyFactory")).address,
    )) as unknown as BurnerProxyFactory;
    const [deployer] = await ethers.getSigners();
    const { chainId } = await ethers.provider.getNetwork();

    // Idempotency gate: a prior run-output that still matches live on-chain
    // state means the demos are already seeded on this deployment.
    const prior = await readSeedOutput(hre.network.name);
    if (prior && !taskArguments.force && !taskArguments.dryRun) {
      if (prior.gate.toLowerCase() === gateAddr.toLowerCase()) {
        const stillLive = await Promise.all(
          prior.listings.map(async (l) => {
            try {
              const listing = await gate.getListing(BigInt(l.listingIdx));
              return (
                listing.exists &&
                listing.publisher === deployer.address &&
                Number(listing.status) !== 2 // not Delisted
              );
            } catch {
              return false;
            }
          }),
        );
        const wanted = targets.map((t) => t.key);
        const liveKeys = prior.listings.filter((_, i) => stillLive[i]).map((l) => l.key);
        if (wanted.every((k) => liveKeys.includes(k))) {
          console.log(
            `Demo listings already seeded on ${gateAddr} ` +
              `(${prior.listings.map((l) => `${l.key}[${l.listingIdx}]`).join(", ")}) — ` +
              "use --force to re-mint.",
          );
          return;
        }
      }
    }

    // --force re-mints WITHOUT delisting the previously seeded listings — a
    // still-Active prior demo would be duplicated in the live feed and
    // orphaned from the run-output record. Refuse until they are delisted
    // (task:recover-seeded-stakes sweeps the deployer's escrow-free unsold
    // listings, demos included).
    if (
      taskArguments.force &&
      !taskArguments.dryRun &&
      prior?.gate.toLowerCase() === gateAddr.toLowerCase()
    ) {
      const orphanChecks = await Promise.all(
        prior.listings
          .filter((l) => targets.some((t) => t.key === l.key))
          .map(async (l) => {
            try {
              const listing = await gate.getListing(BigInt(l.listingIdx));
              const activeOurs =
                listing.exists &&
                Number(listing.status) === 0 && // Active
                listing.publisher === deployer.address;
              return activeOurs ? `${l.key}[${l.listingIdx}]` : undefined;
            } catch {
              return undefined; // out of range — nothing to orphan
            }
          }),
      );
      const orphans = orphanChecks.filter((o): o is string => o !== undefined);
      if (orphans.length > 0) {
        throw new Error(
          `--force would duplicate ${orphans.length} still-Active demo listing(s) in the ` +
            `live feed (${orphans.join(", ")}). Delist them first: ` +
            `npx hardhat --network ${hre.network.name} task:recover-seeded-stakes --execute`,
        );
      }
    }

    const publisher = await deployerPublisherProxy(hre, registry, factory);
    console.log(
      `Publishing ${targets.length} demo listing(s) as ${deployer.address} ` +
        `(burner proxy ${publisher.proxyAddr})`,
    );

    const outListings: SeedOutputListing[] =
      prior?.gate.toLowerCase() === gateAddr.toLowerCase()
        ? prior.listings.filter((l) => !targets.some((t) => t.key === l.key))
        : [];

    for (const target of targets) {
      const r = target.republish;
      console.log(`\n[${target.key}] "${r.title}"`);

      // 1. Fresh crypto material + the IDXF-headered AES-GCM private blob.
      const aesKey = generateKey();
      const iv = generateIv();
      const ivHex = `0x${Buffer.from(iv).toString("hex")}` as `0x${string}`;
      const fileBytes = new Uint8Array(Buffer.from(r.privateFile.base64, "base64"));
      const plaintext = prependFileHeader(
        r.privateFile.fileName,
        r.privateFile.contentType,
        fileBytes,
      );
      const privateEnc = await encryptPrivate({ key: aesKey, iv, plaintext });

      // 2. FHE-encrypt the AES key against (gate, proxy) — the proxy is the
      // on-chain msg.sender of createListing.
      const keyBigInt = BigInt(`0x${Buffer.from(aesKey).toString("hex")}`);
      console.log("   FHE-encrypting the AES key (relayer round-trip)...");
      const enc = await fhevm
        .createEncryptedInput(gateAddr, publisher.proxyAddr)
        .add128(keyBigInt)
        .encrypt();
      const fheHandleHex = ethers.hexlify(enc.handles[0] as Uint8Array) as `0x${string}`;

      // 3. Sign the 4-item ANS-104 bundle with the deployer burner (the same
      // signer identity the frontend uses for its uploads).
      const signer = new EthereumSigner(publisher.burner.privateKey);
      const bundle = await buildSignedBundle({
        signer,
        publicMd: new Uint8Array(Buffer.from(r.publicMdBase64, "base64")),
        privateEnc,
        metaEvidence: {
          title: r.title,
          description: r.description,
          priceCentsUSD: BigInt(r.priceCentsUSD),
          copies: r.metaEvidenceCopies as 0 | 1 | 2,
          releaseStrategy: r.releaseStrategy as 0 | 1 | 2,
          numCopies: BigInt(r.numCopies),
          ivHex,
          fheHandleHex,
        },
      });
      const metaEvidenceURI = `https://arweave.net/${bundle.manifest.id}`;
      console.log(`   manifestId ${bundle.manifest.id}`);

      // 4. Upload children before the manifest (a partial failure never
      // leaves a manifest pointing at nothing). Free-tier enforced inside.
      await uploadItems(
        publisher.burner.privateKey,
        [
          { label: "public.md", item: bundle.publicMd },
          { label: "private.enc", item: bundle.privateEnc },
          { label: "metaEvidence.json", item: bundle.metaEvidence },
          { label: "manifest.json", item: bundle.manifest },
        ],
        { dryRun: taskArguments.dryRun as boolean },
      );

      if (taskArguments.dryRun) {
        console.log("   --dry-run: skipping createListing");
        continue;
      }

      // 5. createListing through the burner proxy, fully staked at the live
      // Chainlink price. The captured titleHex is reused byte-for-byte (the
      // demo titles are exactly 32 bytes — encodeBytes32String would refuse
      // them, and re-encoding could drift).
      const { stakeWei } = await computeSnapshots(hre, gate, BigInt(r.priceCentsUSD));
      const createData = gate.interface.encodeFunctionData("createListing", [
        target.onchain.titleHex,
        BigInt(r.priceCentsUSD),
        r.copies,
        r.releaseStrategy,
        BigInt(r.numCopies),
        enc.handles[0] as unknown as string,
        enc.inputProof as unknown as string,
        ivHex,
        bundle.manifestId,
        metaEvidenceURI,
      ]);
      await ensureBalanceForCall(
        hre,
        deployer,
        publisher.burner.address,
        stakeWei,
        CREATE_GAS_BUDGET,
        "publisher burner",
      );
      console.log(
        `   createListing (stake ${ethers.formatEther(stakeWei)} ETH, ` +
          `${r.priceCentsUSD}¢, copies-cat ${r.copies}, numCopies ${r.numCopies})...`,
      );
      const receipt = await (
        await publisher.proxy.executeBatch([{ to: gateAddr, value: stakeWei, data: createData }], {
          value: stakeWei,
        })
      ).wait();
      const listingIdx = parseEventArg(
        gate.interface,
        receipt!.logs,
        gateAddr,
        "ListingPosted",
        "listingIdx",
      );
      console.log(`   listing ${listingIdx} created — ${metaEvidenceURI}`);

      outListings.push({
        key: target.key,
        listingIdx: listingIdx.toString(),
        manifestId: bundle.manifest.id,
        manifestIdHex: bundle.manifestId,
        metaEvidenceURI,
        keyCtHex: fheHandleHex,
        ivHex,
        aesKeyHex: `0x${Buffer.from(aesKey).toString("hex")}`,
        priceCentsUSD: r.priceCentsUSD,
        copies: r.copies,
        releaseStrategy: r.releaseStrategy,
        fileName: r.privateFile.fileName,
        contentType: r.privateFile.contentType,
      });
    }

    if (taskArguments.dryRun) return;

    const output: SeedOutput = {
      gate: gateAddr,
      chainId: Number(chainId),
      seededAtISO: new Date().toISOString(),
      listings: outListings.sort((a, b) => Number(a.listingIdx) - Number(b.listingIdx)),
    };
    const outPath = seedOutputPath(hre.network.name);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(output, null, 2) + "\n");
    console.log(`\nRun-output written: ${outPath}`);
  });
