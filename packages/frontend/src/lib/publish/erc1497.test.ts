import { describe, it, expect } from "vitest";
import {
  buildMetaEvidence,
  metaEvidenceToBytes,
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

    expect(me.category).toBe("InfoDEX listing");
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
