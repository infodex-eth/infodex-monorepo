// Tests for the M25.1 private-file metadata header + legacy sniff.

import { describe, expect, it } from "vitest";

import { prependFileHeader, sniffContentType, stripFileHeader } from "./file-metadata";

const enc = (s: string) => new TextEncoder().encode(s);

describe("prependFileHeader / stripFileHeader round-trip", () => {
  it("recovers the exact name, MIME, and bytes", () => {
    const body = enc("hello world");
    const blob = prependFileHeader("report.pdf", "application/pdf", body);
    expect(blob).not.toBe(body); // a header was prepended
    const out = stripFileHeader(blob);
    expect(out.fileName).toBe("report.pdf");
    expect(out.contentType).toBe("application/pdf");
    expect(Array.from(out.bytes)).toEqual(Array.from(body));
  });

  it("handles a present name with an empty MIME", () => {
    const body = enc("x");
    const out = stripFileHeader(prependFileHeader("data", "", body));
    expect(out.fileName).toBe("data");
    expect(out.contentType).toBeUndefined();
    expect(Array.from(out.bytes)).toEqual(Array.from(body));
  });

  it("preserves Unicode names byte-for-byte", () => {
    const body = enc("payload");
    const name = "résumé—✓.txt";
    const out = stripFileHeader(prependFileHeader(name, "text/plain", body));
    expect(out.fileName).toBe(name);
    expect(Array.from(out.bytes)).toEqual(Array.from(body));
  });

  it("is deterministic — same inputs produce identical header bytes (M15)", () => {
    const body = enc("same");
    const a = prependFileHeader("a.png", "image/png", body);
    const b = prependFileHeader("a.png", "image/png", body);
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it("prepends nothing when there is no name or type (legacy-shaped)", () => {
    const body = enc("legacy");
    const blob = prependFileHeader(undefined, undefined, body);
    expect(blob).toBe(body); // same reference — byte-identical to pre-M25.1
    const out = stripFileHeader(blob);
    expect(out.fileName).toBeUndefined();
    expect(out.contentType).toBeUndefined();
    expect(Array.from(out.bytes)).toEqual(Array.from(body));
  });
});

describe("stripFileHeader on headerless (legacy) blobs", () => {
  it("returns the blob untouched when the magic is absent", () => {
    const blob = enc("# just markdown, no header");
    const out = stripFileHeader(blob);
    expect(out.fileName).toBeUndefined();
    expect(out.contentType).toBeUndefined();
    expect(out.bytes).toBe(blob);
  });

  it("does not misread a short blob", () => {
    const blob = new Uint8Array([1, 2, 3]);
    const out = stripFileHeader(blob);
    expect(out.bytes).toBe(blob);
    expect(out.fileName).toBeUndefined();
  });
});

describe("sniffContentType (legacy fallback)", () => {
  it("detects PNG / JPEG / GIF / PDF by magic bytes", () => {
    expect(sniffContentType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toEqual({
      contentType: "image/png",
      ext: "png",
    });
    expect(sniffContentType(new Uint8Array([0xff, 0xd8, 0xff]))).toEqual({
      contentType: "image/jpeg",
      ext: "jpg",
    });
    expect(sniffContentType(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toEqual({
      contentType: "image/gif",
      ext: "gif",
    });
    expect(sniffContentType(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toEqual({
      contentType: "application/pdf",
      ext: "pdf",
    });
  });

  it("detects SVG / XML / JSON from the leading token", () => {
    expect(sniffContentType(enc('<svg xmlns="...">'))).toEqual({
      contentType: "image/svg+xml",
      ext: "svg",
    });
    expect(sniffContentType(enc('<?xml version="1.0"?><note/>'))).toEqual({
      contentType: "application/xml",
      ext: "xml",
    });
    expect(sniffContentType(enc('  {"a":1}'))).toEqual({
      contentType: "application/json",
      ext: "json",
    });
  });

  it("returns null for plain markdown and for a brace that isn't JSON", () => {
    expect(sniffContentType(enc("# A title\n\nsome prose"))).toBeNull();
    expect(sniffContentType(enc("{ not json at all"))).toBeNull();
  });
});
