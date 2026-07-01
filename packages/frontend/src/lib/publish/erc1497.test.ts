import { describe, it, expect } from "vitest";
import {
  buildEvidence,
  buildMetaEvidence,
  evidenceToBytes,
  metaEvidenceToBytes,
  parseEvidence,
  parseMetaEvidence,
  ERC1497_INFODEX_QUESTION,
  ERC1497_INFODEX_RULING_TITLES,
  META_EVIDENCE_FILENAME,
  PRIVATE_ENC_FILENAME,
  PUBLIC_MD_FILENAME,
  type BuildMetaEvidenceArgs,
} from "./erc1497";

const BASE_ARGS: BuildMetaEvidenceArgs = {
  title: "Acme guide",
  priceCentsUSD: 1999n,
  copies: 1,
  releaseStrategy: 2,
  numCopies: 100n,
  ivHex: `0x${"a".repeat(24)}` as `0x${string}`,
  fheHandleHex: `0x${"b".repeat(64)}` as `0x${string}`,
};

describe("buildMetaEvidence", () => {
  it("populates the ERC-1497 envelope and the infodex namespace", () => {
    const me = buildMetaEvidence(BASE_ARGS);

    expect(me.category).toBe("infodex listing");
    expect(me.title).toBe("Acme guide");
    expect(me.description).toBe("Acme guide");
    expect(me.question).toBe(ERC1497_INFODEX_QUESTION);
    expect(me.rulingOptions.type).toBe("single-select");
    expect(me.rulingOptions.titles).toEqual([...ERC1497_INFODEX_RULING_TITLES]);
    expect(me.fileURI).toBe(`./${PUBLIC_MD_FILENAME}`);

    expect(me.infodex.privateRef).toBe(`./${PRIVATE_ENC_FILENAME}`);
    expect(me.infodex.ivHex).toBe(BASE_ARGS.ivHex);
    expect(me.infodex.fheHandleHex).toBe(BASE_ARGS.fheHandleHex);
    expect(me.infodex.title).toBe("Acme guide");
    expect(me.infodex.priceCentsUSD).toBe("1999");
    expect(me.infodex.copies).toBe(1);
    expect(me.infodex.releaseStrategy).toBe(2);
    expect(me.infodex.numCopies).toBe("100");
  });

  it("falls back description = title when none supplied", () => {
    const me = buildMetaEvidence(BASE_ARGS);
    expect(me.description).toBe(me.title);
  });

  it("retains an explicit description when provided", () => {
    const me = buildMetaEvidence({ ...BASE_ARGS, description: "long form" });
    expect(me.description).toBe("long form");
  });

  it("serialises BigInt fields without precision loss", () => {
    const big = (1n << 62n) - 7n; // ~4.6e18 — outside Number's safe range
    const me = buildMetaEvidence({ ...BASE_ARGS, priceCentsUSD: big, numCopies: big });
    expect(me.infodex.priceCentsUSD).toBe(big.toString());
    expect(me.infodex.numCopies).toBe(big.toString());
    const parsed = JSON.parse(new TextDecoder().decode(metaEvidenceToBytes(me)));
    expect(parsed.infodex.priceCentsUSD).toBe(big.toString());
  });

  it("includes the expected manifest filename constants", () => {
    expect(META_EVIDENCE_FILENAME).toBe("metaEvidence.json");
    expect(PRIVATE_ENC_FILENAME).toBe("private.enc");
    expect(PUBLIC_MD_FILENAME).toBe("public.md");
  });
});

describe("metaEvidenceToBytes", () => {
  it("returns the same bytes for the same inputs (key-order stability)", () => {
    const a = metaEvidenceToBytes(buildMetaEvidence(BASE_ARGS));
    const b = metaEvidenceToBytes(buildMetaEvidence(BASE_ARGS));
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("changes bytes when any infodex field changes", () => {
    const a = metaEvidenceToBytes(buildMetaEvidence(BASE_ARGS));
    const b = metaEvidenceToBytes(buildMetaEvidence({ ...BASE_ARGS, priceCentsUSD: 2000n }));
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });

  it("round-trips as valid JSON", () => {
    const bytes = metaEvidenceToBytes(buildMetaEvidence(BASE_ARGS));
    const text = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(text);
    expect(parsed.infodex.title).toBe("Acme guide");
    expect(parsed.rulingOptions.titles).toHaveLength(2);
  });
});

describe("parseEvidence (untrusted-JSON sanitiser)", () => {
  it("keeps a well-formed object and caps over-long name/description", () => {
    const ev = parseEvidence({
      name: "x".repeat(500),
      description: "y".repeat(10_000),
      fileURI: "https://arweave.net/abc123",
    });
    expect(ev.name).toHaveLength(120);
    expect(ev.description).toHaveLength(4000);
    expect(ev.fileURI).toBe("https://arweave.net/abc123");
  });

  it("accepts an arweave.net or turbo-gateway.com fileURI", () => {
    expect(parseEvidence({ fileURI: "https://arweave.net/abc" }).fileURI).toBe(
      "https://arweave.net/abc"
    );
    expect(parseEvidence({ fileURI: "https://turbo-gateway.com/raw/abc" }).fileURI).toBe(
      "https://turbo-gateway.com/raw/abc"
    );
  });

  it("drops a non-Arweave / javascript: / relative / ar:// fileURI", () => {
    expect(parseEvidence({ fileURI: "https://evil.example/x" }).fileURI).toBeUndefined();
    expect(parseEvidence({ fileURI: "javascript:alert(1)" }).fileURI).toBeUndefined();
    expect(parseEvidence({ fileURI: "/local/path" }).fileURI).toBeUndefined();
    // `ar://` is permaweb but not http(s) — evidence links must be clickable URLs.
    expect(parseEvidence({ fileURI: "ar://abc" }).fileURI).toBeUndefined();
  });

  it("coerces garbage / non-object input to a safe empty object", () => {
    for (const bad of [null, undefined, 42, "str", [], true]) {
      const ev = parseEvidence(bad);
      expect(ev.name).toBeUndefined();
      expect(ev.description).toBeUndefined();
      expect(ev.fileURI).toBeUndefined();
    }
  });

  it("tolerates partial objects and non-string fields", () => {
    const ev = parseEvidence({ name: "only a name", description: 123, fileURI: {} });
    expect(ev.name).toBe("only a name");
    expect(ev.description).toBeUndefined();
    expect(ev.fileURI).toBeUndefined();
  });

  it("never throws on null/garbage/prototype-less input", () => {
    expect(() => parseEvidence(null)).not.toThrow();
    expect(() => parseEvidence(Object.create(null))).not.toThrow();
    expect(() => parseEvidence("nonsense")).not.toThrow();
  });
});

describe("parseMetaEvidence (untrusted-JSON sanitiser, L7)", () => {
  it("round-trips a well-formed metaEvidence unchanged", () => {
    const me = buildMetaEvidence(BASE_ARGS);
    const parsed = parseMetaEvidence(JSON.parse(JSON.stringify(me)));
    expect(parsed).toEqual(me);
  });

  it("caps every over-long renderable field", () => {
    const parsed = parseMetaEvidence({
      category: "c".repeat(500),
      title: "t".repeat(500),
      description: "d".repeat(20_000),
      question: "q".repeat(2_000),
      rulingOptions: { titles: ["x".repeat(2_000), "ok"], descriptions: ["y".repeat(2_000)] },
      fileURI: "z".repeat(2_000),
      infodex: {},
    });
    expect(parsed.category).toHaveLength(120);
    expect(parsed.title).toHaveLength(200);
    expect(parsed.description).toHaveLength(8000);
    expect(parsed.question).toHaveLength(400);
    expect(parsed.rulingOptions.titles[0]).toHaveLength(400);
    expect(parsed.fileURI).toHaveLength(400);
  });

  it("coerces the infodex protocol fields to their expected types", () => {
    const parsed = parseMetaEvidence({
      infodex: {
        ivHex: "not-hex",
        fheHandleHex: "0xABCDEF",
        priceCentsUSD: -5,
        copies: 9,
        releaseStrategy: "2", // a string, not the number 2
        numCopies: "100",
        title: 123,
      },
    });
    expect(parsed.infodex.ivHex).toBe("0x"); // non-hex → 0x
    expect(parsed.infodex.fheHandleHex).toBe("0xABCDEF"); // valid hex passthrough
    expect(parsed.infodex.priceCentsUSD).toBe("0"); // negative → "0"
    expect(parsed.infodex.copies).toBe(0); // out-of-band → 0
    expect(parsed.infodex.releaseStrategy).toBe(0); // string, not number → 0
    expect(parsed.infodex.numCopies).toBe("100");
    expect(parsed.infodex.title).toBe(""); // non-string → ""
  });

  it("falls back to the canonical question + ruling options when absent", () => {
    const parsed = parseMetaEvidence({});
    expect(parsed.question).toBe(ERC1497_INFODEX_QUESTION);
    expect(parsed.rulingOptions.titles).toEqual([...ERC1497_INFODEX_RULING_TITLES]);
  });

  it("never throws on null/garbage/prototype-less input", () => {
    for (const bad of [null, undefined, 42, "str", [], true, Object.create(null)]) {
      expect(() => parseMetaEvidence(bad)).not.toThrow();
    }
  });
});

describe("buildEvidence / evidenceToBytes (write path unchanged)", () => {
  it("emits all three keys in stable order", () => {
    const e = buildEvidence({ name: "n", description: "d", fileURI: "https://arweave.net/x" });
    const text = new TextDecoder().decode(evidenceToBytes(e));
    expect(text).toBe('{"name":"n","description":"d","fileURI":"https://arweave.net/x"}');
  });

  it("is byte-identical for identical inputs", () => {
    const args = { name: "n", description: "d", fileURI: "https://arweave.net/x" };
    expect(Array.from(evidenceToBytes(buildEvidence(args)))).toEqual(
      Array.from(evidenceToBytes(buildEvidence(args)))
    );
  });
});
