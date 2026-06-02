import { describe, expect, it } from "vitest";

import { expandInlineImages, inlineImageToken, type InlineImageMap } from "./markdown-images";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const SVG = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=";

describe("inlineImageToken", () => {
  it("embeds the mime + literal ellipsis + id", () => {
    expect(inlineImageToken(1, "image/png")).toBe("data:image/png;base64,...#1");
    expect(inlineImageToken(7, "image/svg+xml")).toBe("data:image/svg+xml;base64,...#7");
  });
});

describe("expandInlineImages", () => {
  it("expands a single token back to its full data URL", () => {
    const images: InlineImageMap = { "1": PNG };
    const md = `Look:\n\n![chart](${inlineImageToken(1, "image/png")})\n`;
    expect(expandInlineImages(md, images)).toBe(`Look:\n\n![chart](${PNG})\n`);
  });

  it("expands multiple tokens independently", () => {
    const images: InlineImageMap = { "1": PNG, "2": SVG };
    const md = `![a](${inlineImageToken(1, "image/png")}) ![b](${inlineImageToken(2, "image/svg+xml")})`;
    expect(expandInlineImages(md, images)).toBe(`![a](${PNG}) ![b](${SVG})`);
  });

  it("does not let #1 partially match #10 (no prefix collision)", () => {
    const images: InlineImageMap = { "1": PNG, "10": SVG };
    const md = `![a](${inlineImageToken(1, "image/png")})\n![b](${inlineImageToken(10, "image/svg+xml")})`;
    const out = expandInlineImages(md, images);
    expect(out).toContain(`![a](${PNG})`);
    expect(out).toContain(`![b](${SVG})`);
    // The #1 expansion must not have eaten the "0" of #10.
    expect(out).not.toContain("...#");
  });

  it("leaves a token with no map entry untouched", () => {
    const md = `![orphan](${inlineImageToken(3, "image/png")})`;
    expect(expandInlineImages(md, {})).toBe(md);
  });

  it("is a no-op on markdown that has no tokens (e.g. full data URLs)", () => {
    const md = `prose ![real](${PNG}) more`;
    expect(expandInlineImages(md, { "1": SVG })).toBe(md);
  });

  it("ignores a |height suffix in the alt — only the (...) token is expanded", () => {
    // The editor's height feature writes `![alt|H](token)`; the `|H` lives in
    // the alt, OUTSIDE the `(...)` URL that TOKEN_RE matches, so expansion is
    // unaffected and the suffix is preserved verbatim.
    const images: InlineImageMap = { "1": PNG };
    const md = `![chart|240](${inlineImageToken(1, "image/png")})`;
    expect(expandInlineImages(md, images)).toBe(`![chart|240](${PNG})`);
  });
});
