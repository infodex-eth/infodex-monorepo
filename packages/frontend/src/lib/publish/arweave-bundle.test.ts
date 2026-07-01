import { describe, it, expect, beforeAll } from "vitest";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { deriveBurner, signEip191 } from "@/lib/burner/burner-signer";
import { encryptPrivate } from "./aes";
import { buildSignedBundle, type BuildSignedBundleArgs } from "./arweave-bundle";
import type { BuildMetaEvidenceArgs } from "./erc1497";

// Frozen master so every test in this file ends up with the same burner
// address and burner privkey — turns "same inputs → same outputs" into a
// concrete bytes-level assertion instead of just a within-run round trip.
const FROZEN_MASTER = hkdf(
  sha256,
  new Uint8Array(32).fill(0x42), // ikm
  new TextEncoder().encode("infodex-master-v1"), // salt
  new TextEncoder().encode("master"), // info
  32
);

const FROZEN_BURNER = deriveBurner(FROZEN_MASTER);

const FROZEN_AES_KEY = new Uint8Array(16).fill(0xab);
// AES IV pinned so the encrypted private blob is byte-deterministic.
const FROZEN_IV = new Uint8Array(12).fill(0xcd);
const FROZEN_IV_HEX =
  `0x${Array.from(FROZEN_IV, (b) => b.toString(16).padStart(2, "0")).join("")}` as `0x${string}`;

const PUBLIC_MD = new TextEncoder().encode(
  "# Acme guide\n\nA short markdown body so the data-item is well over the 80-byte MIN_BINARY_SIZE.\n"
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

let FROZEN_PRIVATE_ENC: Uint8Array;
let BASE_ARGS: BuildSignedBundleArgs;

beforeAll(async () => {
  FROZEN_PRIVATE_ENC = await encryptPrivate({
    key: FROZEN_AES_KEY,
    iv: FROZEN_IV,
    plaintext: PRIVATE_PLAINTEXT,
  });
  BASE_ARGS = {
    signer: FROZEN_BURNER.ethereumSigner,
    publicMd: PUBLIC_MD,
    privateEnc: FROZEN_PRIVATE_ENC,
    metaEvidence: META_EVIDENCE_ARGS,
  };
});

describe("BurnerEthereumSigner RFC 6979 determinism (the M8 foundation)", () => {
  it("produces identical 65-byte signatures across two invocations", async () => {
    const message = new TextEncoder().encode("ans104-signature-data-stand-in");
    const a = await FROZEN_BURNER.ethereumSigner.sign(message);
    const b = await FROZEN_BURNER.ethereumSigner.sign(message);
    expect(a.length).toBe(65);
    expect(b.length).toBe(65);
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("matches the sync signEip191 primitive byte-for-byte", async () => {
    const message = new TextEncoder().encode("another-message");
    const viaSigner = await FROZEN_BURNER.ethereumSigner.sign(message);
    const viaPrimitive = signEip191(FROZEN_BURNER.privateKey, message);
    expect(Array.from(viaSigner)).toEqual(Array.from(viaPrimitive));
  });

  it("changes the signature when a single message byte changes", async () => {
    const m1 = new Uint8Array([1, 2, 3, 4]);
    const m2 = new Uint8Array([1, 2, 3, 5]);
    const a = await FROZEN_BURNER.ethereumSigner.sign(m1);
    const b = await FROZEN_BURNER.ethereumSigner.sign(m2);
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });
});

describe("buildSignedBundle", () => {
  it("emits four signed items in the spec order with the expected MIME types", async () => {
    const bundle = await buildSignedBundle(BASE_ARGS);
    const { DataItem } = await import("@dha-team/arbundles/web");

    const items = [bundle.publicMd, bundle.privateEnc, bundle.metaEvidence, bundle.manifest];
    for (const item of items) {
      expect(item.signedBytes.byteLength).toBe(item.byteCount);
      expect(item.rawId.length).toBe(32);
      expect(item.idHex.startsWith("0x")).toBe(true);
      // Re-hydrate and verify via arbundles (Buffer.from copies the bytes).
      const di = new DataItem(Buffer.from(item.signedBytes));
      await expect(DataItem.verify(di.getRaw())).resolves.toBe(true);
    }

    const ct = (item: { signedBytes: Uint8Array }) => {
      const di = new DataItem(Buffer.from(item.signedBytes));
      const tag = di.tags.find((t) => t.name === "Content-Type");
      return tag?.value;
    };
    expect(ct(bundle.publicMd)).toBe("text/markdown");
    expect(ct(bundle.privateEnc)).toBe("application/octet-stream");
    expect(ct(bundle.metaEvidence)).toBe("application/json");
    expect(ct(bundle.manifest)).toBe("application/x.arweave-manifest+json");
  });

  it("the manifest references the prior three data-item ids and indexes metaEvidence.json", async () => {
    const bundle = await buildSignedBundle(BASE_ARGS);
    expect(bundle.manifestJson.manifest).toBe("arweave/paths");
    expect(bundle.manifestJson.version).toBe("0.2.0");
    expect(bundle.manifestJson.index.path).toBe("metaEvidence.json");
    expect(bundle.manifestJson.paths["public.md"]).toEqual({ id: bundle.publicMd.id });
    expect(bundle.manifestJson.paths["private.enc"]).toEqual({ id: bundle.privateEnc.id });
    expect(bundle.manifestJson.paths["metaEvidence.json"]).toEqual({ id: bundle.metaEvidence.id });
  });

  it("manifestId mirrors manifest.idHex (the on-chain bytes32 value)", async () => {
    const bundle = await buildSignedBundle(BASE_ARGS);
    expect(bundle.manifestId).toBe(bundle.manifest.idHex);
    expect(bundle.manifestId).not.toBe(`0x${"00".repeat(32)}`); // contract rejects bytes32(0)
  });

  it("full pipeline is byte-deterministic for fixed inputs (M15 recovery invariant)", async () => {
    const a = await buildSignedBundle(BASE_ARGS);
    const b = await buildSignedBundle(BASE_ARGS);
    for (const key of ["publicMd", "privateEnc", "metaEvidence", "manifest"] as const) {
      expect(a[key].id).toBe(b[key].id);
      expect(a[key].idHex).toBe(b[key].idHex);
      expect(Array.from(a[key].signedBytes)).toEqual(Array.from(b[key].signedBytes));
    }
    expect(a.manifestId).toBe(b.manifestId);
  });

  it("manifestId matches a frozen vector — proves cross-process determinism", async () => {
    // Cross-process determinism: pinning the vector here is the only way to
    // detect drift introduced by a future arbundles bump, an inadvertent
    // anchor injection, or tag-order reshuffling. Values produced by this
    // test under Node + happy-dom on first green CI. M26.1: metaEvidence.idHex +
    // manifestId regenerated after the InfoDEX→infodex rename flipped the
    // erc1497 `category` string ("infodex listing"); publicMd/privateEnc are
    // domain-independent and unchanged.
    const bundle = await buildSignedBundle(BASE_ARGS);
    expect(bundle.publicMd.idHex).toBe(
      "0x8e2540dfbc36d31a0d858b8e54980bb0d333a7971b390fc5f5d9aea0948461e4"
    );
    expect(bundle.privateEnc.idHex).toBe(
      "0x93498a126f2ec60503b0794a8acae354860d69e114ead57f6ff0d0dfd04bde9c"
    );
    expect(bundle.metaEvidence.idHex).toBe(
      "0x57f99671f93ad048a08fab0970951cf129e2077028463b7e6e16e58864882027"
    );
    expect(bundle.manifestId).toBe(
      "0x6b2f3e82c288515dc96dcb8530b351578d49275d2eb3366b3316a73af72d89c3"
    );
  });

  it("changing the markdown changes only the publicMd id and (transitively) the manifestId", async () => {
    const a = await buildSignedBundle(BASE_ARGS);
    const b = await buildSignedBundle({
      ...BASE_ARGS,
      publicMd: new TextEncoder().encode(
        "# Different\n\nDifferent body content — still well over MIN_BINARY_SIZE.\n"
      ),
    });
    expect(a.publicMd.idHex).not.toBe(b.publicMd.idHex);
    expect(a.manifestId).not.toBe(b.manifestId);
    // private + metaEvidence inputs unchanged → ids stable
    expect(a.privateEnc.idHex).toBe(b.privateEnc.idHex);
    expect(a.metaEvidence.idHex).toBe(b.metaEvidence.idHex);
  });

  it("changing the FHE handle changes metaEvidence + manifest but not the file items", async () => {
    const a = await buildSignedBundle(BASE_ARGS);
    const b = await buildSignedBundle({
      ...BASE_ARGS,
      metaEvidence: {
        ...META_EVIDENCE_ARGS,
        fheHandleHex: `0x${"22".repeat(32)}` as `0x${string}`,
      },
    });
    expect(a.publicMd.idHex).toBe(b.publicMd.idHex);
    expect(a.privateEnc.idHex).toBe(b.privateEnc.idHex);
    expect(a.metaEvidence.idHex).not.toBe(b.metaEvidence.idHex);
    expect(a.manifestId).not.toBe(b.manifestId);
  });
});
