import { hkdfSync } from "node:crypto";
import { EthereumSigner } from "@dha-team/arbundles";
import { expect } from "chai";
import { burnerKeyFromMaster } from "../tasks/lib/burnerDerivation";
import { decryptPrivate, encryptPrivate } from "../tasks/lib/publish/aes";
import { buildSignedBundle } from "../tasks/lib/publish/arweaveBundle";
import type { BuildMetaEvidenceArgs } from "../tasks/lib/publish/erc1497";
import { prependFileHeader, stripFileHeader } from "../tasks/lib/publish/fileMetadata";

/**
 * Parity guard for the Node port of the frontend publish pipeline
 * (`tasks/lib/publish/*` vs `packages/frontend/src/lib/publish/*`).
 *
 * The frozen vectors below are copied VERBATIM from the frontend's
 * `arweave-bundle.test.ts` ("manifestId matches a frozen vector"). If this
 * port reproduces the same four data-item ids from the same frozen inputs,
 * every byte of the pipeline matches: AES-GCM blob format, the IDXF header,
 * the ERC-1497 field order, the ANS-104 tag set, and the RFC-6979 EIP-191
 * signature (arbundles' `EthereumSigner` here vs the browser
 * `BurnerEthereumSigner` there). A drift in ANY of them changes an id.
 *
 * Update BOTH test files together if the pipeline ever changes shape.
 */

// Frozen master mirroring the frontend test: hkdf(sha256, 32×0x42,
// "infodex-master-v1", "master", 32), then the standard burner expansion.
const FROZEN_MASTER = new Uint8Array(
  hkdfSync(
    "sha256",
    Buffer.alloc(32, 0x42),
    Buffer.from("infodex-master-v1"),
    Buffer.from("master"),
    32,
  ),
);

const FROZEN_AES_KEY = new Uint8Array(16).fill(0xab);
const FROZEN_IV = new Uint8Array(12).fill(0xcd);
const FROZEN_IV_HEX =
  `0x${Array.from(FROZEN_IV, (b) => b.toString(16).padStart(2, "0")).join("")}` as `0x${string}`;

const PUBLIC_MD = new TextEncoder().encode(
  "# Acme guide\n\nA short markdown body so the data-item is well over the 80-byte MIN_BINARY_SIZE.\n",
);
const PRIVATE_PLAINTEXT = new TextEncoder().encode("the-secret-payload");

const META_EVIDENCE_ARGS: BuildMetaEvidenceArgs = {
  title: "Acme guide",
  priceCentsUSD: 1999n,
  copies: 1,
  releaseStrategy: 2,
  numCopies: 100n,
  ivHex: FROZEN_IV_HEX,
  fheHandleHex: `0x${"11".repeat(32)}` as `0x${string}`,
};

describe("DemoManifestParity — tasks/lib/publish vs the frontend pipeline", function () {
  it("reproduces the frontend's frozen data-item ids byte-for-byte", async function () {
    const burnerKey = burnerKeyFromMaster(FROZEN_MASTER);
    const signer = new EthereumSigner(burnerKey);
    const privateEnc = await encryptPrivate({
      key: FROZEN_AES_KEY,
      iv: FROZEN_IV,
      plaintext: PRIVATE_PLAINTEXT,
    });
    const bundle = await buildSignedBundle({
      signer,
      publicMd: PUBLIC_MD,
      privateEnc,
      metaEvidence: META_EVIDENCE_ARGS,
    });

    // Frozen vectors from packages/frontend/src/lib/publish/arweave-bundle.test.ts.
    expect(bundle.publicMd.idHex).to.equal(
      "0x8e2540dfbc36d31a0d858b8e54980bb0d333a7971b390fc5f5d9aea0948461e4",
    );
    expect(bundle.privateEnc.idHex).to.equal(
      "0x93498a126f2ec60503b0794a8acae354860d69e114ead57f6ff0d0dfd04bde9c",
    );
    expect(bundle.metaEvidence.idHex).to.equal(
      "0x57f99671f93ad048a08fab0970951cf129e2077028463b7e6e16e58864882027",
    );
    expect(bundle.manifestId).to.equal(
      "0x6b2f3e82c288515dc96dcb8530b351578d49275d2eb3366b3316a73af72d89c3",
    );
    expect(bundle.manifestJson.index.path).to.equal("metaEvidence.json");
  });

  it("round-trips the IDXF header + AES-GCM blob (buyer decrypt path)", async function () {
    const key = FROZEN_AES_KEY;
    const fileBytes = new TextEncoder().encode("abc1-2345-6789-1011");
    const plaintext = prependFileHeader("giftcard.txt", "text/plain", fileBytes);
    const blob = await encryptPrivate({ key, iv: FROZEN_IV, plaintext });

    const decrypted = await decryptPrivate({ key, blob });
    const recovered = stripFileHeader(decrypted);
    expect(recovered.fileName).to.equal("giftcard.txt");
    expect(recovered.contentType).to.equal("text/plain");
    expect(Buffer.from(recovered.bytes).toString()).to.equal("abc1-2345-6789-1011");
    // The blob's IV prefix is the on-chain `Listing.iv` commitment.
    expect(Buffer.from(blob.subarray(0, 12))).to.deep.equal(Buffer.from(FROZEN_IV));
  });
});
