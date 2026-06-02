// Tests for processMarkdown — the safe-mode link defanging (untrusted
// publisher content) and the `![alt|H]` image-height renderer.
//
// Runs under happy-dom so DOMPurify has a real `window`. processMarkdown is the
// single render pipeline behind MarkdownViewer (5 sites); safe mode is wired at
// the 3 untrusted sites (listing detail, buy panel, editor preview).

import { describe, expect, it } from "vitest";

import { processMarkdown } from "./markdown";

describe("processMarkdown — safe mode (untrusted links)", () => {
  it("renders a markdown link as non-clickable `label (url)` text, no <a>", () => {
    const html = processMarkdown("[click me](https://evil.example/phish)", { safe: true });
    expect(html).toContain("click me (https://evil.example/phish)");
    expect(html).not.toContain("<a");
    expect(html).not.toContain("href=");
  });

  it("collapses a gfm autolink (text === href) to the url once", () => {
    const html = processMarkdown("see https://evil.example for details", { safe: true });
    expect(html).toContain("https://evil.example");
    // Not doubled as "https://evil.example (https://evil.example)".
    expect(html).not.toMatch(/https:\/\/evil\.example\s*\(https:\/\/evil\.example\)/);
    expect(html).not.toContain("<a");
  });

  it("renders a wikilink as `alias (/notes/Page)` text, not an <a data-internal>", () => {
    const html = processMarkdown("[[SecretPage|Click here]]", { safe: true });
    expect(html).toContain("Click here (/notes/SecretPage)");
    expect(html).not.toContain("<a");
    expect(html).not.toContain("data-internal");
  });

  it("unwraps any raw <a> in the source (FORBID_TAGS defense-in-depth), keeping text", () => {
    const html = processMarkdown('<a href="https://evil.example">raw anchor</a>', { safe: true });
    expect(html).toContain("raw anchor");
    expect(html).not.toContain("<a");
    expect(html).not.toContain("evil.example"); // the href is dropped with the tag
  });
});

describe("processMarkdown — default mode (trusted links stay live)", () => {
  it("keeps markdown links clickable", () => {
    const html = processMarkdown("[example](https://example.com)");
    expect(html).toContain("<a");
    expect(html).toContain('href="https://example.com"');
  });

  it("keeps wikilinks as internal anchors", () => {
    const html = processMarkdown("[[Page]]");
    expect(html).toContain("<a");
    expect(html).toContain("data-internal");
    expect(html).toContain('href="/notes/Page"');
  });
});

describe("processMarkdown — image height (`![alt|H]`, both modes)", () => {
  it("emits a height attribute and strips the |H suffix from alt", () => {
    const html = processMarkdown("![diagram|240](https://img.example/a.png)");
    expect(html).toContain('height="240"');
    expect(html).toContain('alt="diagram"');
    expect(html).not.toContain('alt="diagram|240"');
  });

  it("applies in safe mode too", () => {
    const html = processMarkdown("![diagram|240](https://img.example/a.png)", { safe: true });
    expect(html).toContain('height="240"');
    expect(html).toContain('alt="diagram"');
  });

  it("renders no height attribute without a |H suffix", () => {
    const html = processMarkdown("![plain](https://img.example/a.png)");
    expect(html).toContain("<img");
    expect(html).not.toContain("height=");
  });

  it("only treats a TRAILING |<digits> as the size; literal pipes are preserved", () => {
    const noDigits = processMarkdown("![a|b|c](https://img.example/a.png)");
    expect(noDigits).toContain('alt="a|b|c"');
    expect(noDigits).not.toContain("height=");

    const trailing = processMarkdown("![left | right|180](https://img.example/a.png)");
    expect(trailing).toContain('height="180"');
    expect(trailing).toContain('alt="left | right"');
  });

  it("does not let inline styles through (FORBID_ATTR style)", () => {
    const html = processMarkdown('<img src="https://img.example/a.png" style="position:fixed">');
    expect(html).not.toContain("style=");
  });

  it("applies the size as an inline max-height (this is what actually sizes the image)", () => {
    const html = processMarkdown("![diagram|240](https://img.example/a.png)");
    expect(html).toMatch(/style="[^"]*max-height:\s*240px/);
  });

  it("applies the inline max-height in safe mode too", () => {
    const html = processMarkdown("![diagram|240](https://img.example/a.png)", { safe: true });
    expect(html).toMatch(/style="[^"]*max-height:\s*240px/);
  });

  it("clamps an absurd height to the 2000px ceiling", () => {
    const html = processMarkdown("![diagram|99999](https://img.example/a.png)");
    expect(html).toMatch(/max-height:\s*2000px/);
    expect(html).not.toContain("99999px");
  });

  it("never derives an inline style from a non-numeric height attr", () => {
    // Raw-HTML path: a forged, non-digits `height` can't smuggle CSS through the
    // sizing hook (the hook only acts on `/^\d+$/`), and FORBID_ATTR already
    // stripped any author `style`.
    const html = processMarkdown('<img src="https://img.example/a.png" height="9px;position:fixed">');
    expect(html).not.toContain("style=");
  });
});
