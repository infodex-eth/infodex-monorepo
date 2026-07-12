import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { task } from "hardhat/config";
import type { HardhatRuntimeEnvironment } from "hardhat/types";
import type { TaskArguments } from "hardhat/types";
import type { FHEListingsGate } from "../types";

/**
 * Captures the demo listings from a PREVIOUS FHEListingsGate deployment into
 * the committed fixture `tasks/data/demo-listings.json` (read-only — no
 * transactions). The fixture is what `task:seed-demo-listings` republishes
 * after every redeploy, so the demo stack keeps its three canonical listings
 * (gift card / investment alpha / art work) without manual UI publishing.
 *
 * Per listing the fixture records three blocks:
 *   - `onchain`     — the old gate's full Listing struct (provenance only;
 *                     snapshots/keys are never re-used on a new deploy).
 *   - `oldArweave`  — the old manifest id + the EXACT `public.md` bytes and
 *                     `metaEvidence.json` fetched from Arweave (permanent, so
 *                     recoverable long after the old gate is abandoned).
 *   - `republish`   — the inputs the seed task needs: title/description/price/
 *                     copies/numCopies/releaseStrategy + `public.md` + the
 *                     PRIVATE file plaintext. The old `private.enc` cannot be
 *                     decrypted without the original publisher wallet, so the
 *                     private payloads are pinned here from their known specs.
 *
 * Discovery: probes `getListing(0..N)` on the old gate and auto-maps rows to
 * fixture keys by title keyword (gift → giftcard, invest/alpha → investment,
 * art → artwork). Use `--list` to inspect what the old gate holds and
 * `--indices "i,j,k"` to override the auto-selection.
 *
 * Usage:
 *   npx hardhat --network sepolia task:capture-demo-listings --list
 *   npx hardhat --network sepolia task:capture-demo-listings
 *   npx hardhat --network sepolia task:capture-demo-listings --gate 0x... --indices "0,1,2"
 */

/// The gate the three demo listings were manually published to (the
/// deployment immediately before the 2026-07-11 window-resize redeploy).
const DEFAULT_OLD_GATE = "0x159D495C250BF54Ff3B1c52B5F11c091C7aDcF13";

/// Highest listing index probed during discovery.
const PROBE_MAX = 30;

const ARWEAVE_GATEWAY = "https://arweave.net";
const FETCH_TIMEOUT_MS = 20_000;
const FETCH_ATTEMPTS = 3;

const NUM_COPIES_CATEGORY = ["One", "N", "Infinite"] as const;
const RELEASE_STRATEGY = ["SoftFinality", "SafeFinality", "HardFinality"] as const;
const LISTING_STATUS = ["Active", "Sold", "Delisted"] as const;

type FixtureKey = "giftcard" | "investment" | "artwork";

/// The user-pinned private payloads. The originals live only inside the old
/// (undecryptable) `private.enc` blobs; these are their canonical specs.
const PRIVATE_FILE_SPECS: Record<
  FixtureKey,
  { fileName: string; contentType: string; bytes: () => Promise<Uint8Array> }
> = {
  giftcard: {
    fileName: "giftcard.txt",
    contentType: "text/plain",
    bytes: async () => new TextEncoder().encode("abc1-2345-6789-1011"),
  },
  investment: {
    fileName: "investment.txt",
    contentType: "text/plain",
    bytes: async () => new TextEncoder().encode("zama token to the moon"),
  },
  artwork: {
    fileName: "favicon.svg",
    contentType: "image/svg+xml",
    bytes: async () =>
      new Uint8Array(await readFile(path.resolve(__dirname, "../../frontend/public/favicon.svg"))),
  },
};

/// Title keyword → fixture key. First match wins; ambiguity is a hard error
/// (use --indices + the deterministic keyword order to resolve manually).
/// The live titles: "An example: gift card (not real)" / "An example: trading
/// alpha (fake)" / "Example: digital content - image".
const TITLE_KEYWORDS: [RegExp, FixtureKey][] = [
  [/gift/i, "giftcard"],
  [/invest|alpha/i, "investment"],
  [/image|digital|artwork/i, "artwork"],
];

/// bytes32 title → UTF-8 (strips trailing NULs; tolerant of non-null-terminated
/// padding, unlike ethers.decodeBytes32String).
function decodeTitle(titleHex: string, ethers: HardhatRuntimeEnvironment["ethers"]): string {
  const bytes = ethers.getBytes(titleHex);
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/// On-chain bytes32 manifestId → 43-char base64url Arweave tx id (mirrors the
/// frontend's `manifestIdToArweavePath`).
function manifestIdToArweavePath(manifestIdHex: string): string {
  return Buffer.from(manifestIdHex.replace(/^0x/, ""), "hex").toString("base64url");
}

async function fetchWithRetry(url: string): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    try {
      const resp = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (resp.ok) return resp;
      lastError = new Error(`HTTP ${resp.status}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < FETCH_ATTEMPTS) await new Promise((r) => setTimeout(r, attempt * 2000));
  }
  throw new Error(`fetch ${url} failed after ${FETCH_ATTEMPTS} attempts: ${lastError}`);
}

/// Fetch a manifest child by path. `/raw/<id>` serves data items directly
/// (no per-id sandbox redirect), so resolve the manifest JSON there and fetch
/// the child by its own id; fall back to the settled path-resolution route.
async function fetchManifestChild(
  manifestArweaveId: string,
  childPath: string,
): Promise<Uint8Array> {
  try {
    const manifestResp = await fetchWithRetry(`${ARWEAVE_GATEWAY}/raw/${manifestArweaveId}`);
    const manifest = (await manifestResp.json()) as {
      paths?: Record<string, { id?: string }>;
    };
    const childId = manifest.paths?.[childPath]?.id;
    if (childId) {
      const childResp = await fetchWithRetry(`${ARWEAVE_GATEWAY}/raw/${childId}`);
      return new Uint8Array(await childResp.arrayBuffer());
    }
  } catch {
    // fall through to settled path resolution
  }
  const settled = await fetchWithRetry(`${ARWEAVE_GATEWAY}/${manifestArweaveId}/${childPath}`);
  return new Uint8Array(await settled.arrayBuffer());
}

task(
  "task:capture-demo-listings",
  "Captures the demo listings from a previous gate deployment into tasks/data/demo-listings.json",
)
  .addOptionalParam("gate", "The OLD FHEListingsGate address to read from", DEFAULT_OLD_GATE)
  .addOptionalParam("indices", 'Explicit listing indices to capture, e.g. "0,1,2"')
  .addOptionalParam("out", "Fixture output path", "tasks/data/demo-listings.json")
  .addOptionalParam(
    "sourceCommit",
    "Provenance: the commit whose deploy is being read",
    "263e47483",
  )
  .addFlag("list", "Only print the old gate's listings (no fixture written)")
  .setAction(async function (taskArguments: TaskArguments, hre: HardhatRuntimeEnvironment) {
    const { ethers } = hre;
    const gateAddr = taskArguments.gate as string;
    const gate = (await ethers.getContractAt(
      "FHEListingsGate",
      gateAddr,
    )) as unknown as FHEListingsGate;
    const { chainId } = await ethers.provider.getNetwork();

    console.log(`Probing listings on old gate ${gateAddr} (chainId ${chainId})...`);
    const rows: { idx: number; listing: Awaited<ReturnType<FHEListingsGate["getListing"]>> }[] = [];
    for (let idx = 0; idx <= PROBE_MAX; idx++) {
      // `listings[idx]` reverts past the array end (append-only storage
      // array) — the first out-of-bounds read IS the end-of-listings signal.
      let listing: Awaited<ReturnType<FHEListingsGate["getListing"]>>;
      try {
        listing = await gate.getListing(idx);
      } catch {
        break;
      }
      if (!listing.exists) continue;
      rows.push({ idx, listing });
    }
    if (rows.length === 0) throw new Error(`No listings found on ${gateAddr}`);

    for (const { idx, listing } of rows) {
      console.log(
        `  [${idx}] "${decodeTitle(listing.title, ethers)}"  ` +
          `${Number(listing.priceCentsUSD)}¢  ${NUM_COPIES_CATEGORY[Number(listing.copies)]}  ` +
          `${RELEASE_STRATEGY[Number(listing.releaseStrategy)]}  ` +
          `${LISTING_STATUS[Number(listing.status)]}  publisher ${listing.publisher}`,
      );
    }
    if (taskArguments.list) return;

    // Resolve which rows are the three demo listings.
    let selected: { idx: number; key: FixtureKey }[];
    if (taskArguments.indices) {
      const indices = (taskArguments.indices as string)
        .split(",")
        .map((s) => parseInt(s.trim(), 10));
      selected = indices.map((idx) => {
        const row = rows.find((r) => r.idx === idx);
        if (!row) throw new Error(`--indices: listing ${idx} does not exist on ${gateAddr}`);
        const title = decodeTitle(row.listing.title, ethers);
        const match = TITLE_KEYWORDS.find(([re]) => re.test(title));
        if (!match) throw new Error(`Listing ${idx} "${title}" matches no demo keyword`);
        return { idx, key: match[1] };
      });
    } else {
      selected = [];
      for (const [re, key] of TITLE_KEYWORDS) {
        const matches = rows.filter(
          (r) =>
            re.test(decodeTitle(r.listing.title, ethers)) && !selected.some((s) => s.idx === r.idx),
        );
        if (matches.length === 0) {
          throw new Error(`No listing matching /${re.source}/ found — pass --indices explicitly`);
        }
        if (matches.length > 1) {
          throw new Error(
            `Multiple listings match /${re.source}/ (${matches.map((m) => m.idx).join(", ")}) — ` +
              "pass --indices explicitly",
          );
        }
        selected.push({ idx: matches[0].idx, key });
      }
    }
    if (new Set(selected.map((s) => s.key)).size !== 3) {
      throw new Error(`Selection did not resolve all three demo keys: ${JSON.stringify(selected)}`);
    }
    selected.sort((a, b) => a.idx - b.idx);

    // Assemble the fixture entries.
    const fixtureListings = [];
    for (const { idx, key } of selected) {
      const listing = rows.find((r) => r.idx === idx)!.listing;
      const title = decodeTitle(listing.title, ethers);
      const manifestArweaveId = manifestIdToArweavePath(listing.manifestId);
      console.log(`\nCapturing [${idx}] "${title}" (${key}) — manifest ${manifestArweaveId}`);

      console.log("  fetching public.md from Arweave...");
      const publicMd = await fetchManifestChild(manifestArweaveId, "public.md");
      console.log(`  public.md: ${publicMd.length} bytes`);

      console.log("  fetching metaEvidence.json from Arweave...");
      const metaEvidenceBytes = await fetchManifestChild(manifestArweaveId, "metaEvidence.json");
      const metaEvidence = JSON.parse(new TextDecoder().decode(metaEvidenceBytes)) as {
        description?: string;
        infodex?: Record<string, unknown>;
      };

      const spec = PRIVATE_FILE_SPECS[key];
      const privateBytes = await spec.bytes();
      console.log(`  private payload: ${spec.fileName} (${privateBytes.length} bytes)`);

      fixtureListings.push({
        key,
        onchain: {
          oldListingIdx: idx,
          title,
          titleHex: listing.title,
          publisher: listing.publisher,
          priceCentsUSD: listing.priceCentsUSD.toString(),
          copies: Number(listing.copies),
          numCopies: listing.numCopies.toString(),
          releaseStrategy: Number(listing.releaseStrategy),
          status: Number(listing.status),
          blockTimestampWhenPosted: listing.blockTimestampWhenPosted.toString(),
          ivHex: listing.iv,
          keyCtHex: listing.keyCt,
          manifestIdHex: listing.manifestId,
          stakedWei: listing.stakedWei.toString(),
          snapshotCourtCostWei: listing.snapshotCourtCostWei.toString(),
          snapshotDeterrenceWei: listing.snapshotDeterrenceWei.toString(),
        },
        oldArweave: {
          manifestId: manifestArweaveId,
          manifestUrl: `${ARWEAVE_GATEWAY}/${manifestArweaveId}`,
          metaEvidence,
          publicMdBase64: Buffer.from(publicMd).toString("base64"),
        },
        republish: {
          title,
          description:
            typeof metaEvidence.description === "string" ? metaEvidence.description : title,
          priceCentsUSD: listing.priceCentsUSD.toString(),
          copies: Number(listing.copies),
          // The CREATION-time copy count from the old metaEvidence — the
          // on-chain `numCopies` is mutated by purchases (N decrements,
          // Infinite counts concurrent buys), so it is NOT the create param.
          numCopies: String(metaEvidence.infodex?.numCopies ?? listing.numCopies),
          releaseStrategy: Number(listing.releaseStrategy),
          // The old manifest's `infodex.copies` value, replayed verbatim into
          // the new metaEvidence (its enum convention drifted from the
          // on-chain one at some point — ground truth beats either doc).
          metaEvidenceCopies: (metaEvidence.infodex?.copies ?? Number(listing.copies)) as number,
          publicMdBase64: Buffer.from(publicMd).toString("base64"),
          privateFile: {
            fileName: spec.fileName,
            contentType: spec.contentType,
            base64: Buffer.from(privateBytes).toString("base64"),
          },
        },
      });
    }

    const fixture = {
      schemaVersion: 1,
      capturedFrom: {
        gate: gateAddr,
        commit: taskArguments.sourceCommit as string,
        chainId: Number(chainId),
        capturedAtISO: new Date().toISOString(),
      },
      listings: fixtureListings,
    };

    const outPath = path.resolve(__dirname, "..", taskArguments.out as string);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(fixture, null, 2) + "\n");
    console.log(`\nFixture written: ${outPath}`);
    console.log(
      `Captured ${fixtureListings.length} listings: ` +
        fixtureListings.map((l) => `${l.key}[${l.onchain.oldListingIdx}]`).join(", "),
    );
  });
