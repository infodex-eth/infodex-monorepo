// Tests for safeHttpUrl — the http(s)-only allow-list guarding every
// attacker-controlled URL that reaches an `<a href>` / `<img src>` (profile
// manifest fields, dispute-evidence links). The security property is: only
// `http:`/`https:` survive; every script-bearing or non-web scheme returns
// undefined so the caller renders plain text instead of a live link.

import { describe, expect, it } from "vitest";

import { safeHttpUrl } from "./url";

describe("safeHttpUrl", () => {
  it("accepts http and https URLs, returning the normalised form", () => {
    expect(safeHttpUrl("https://arweave.net/abc")).toBe("https://arweave.net/abc");
    expect(safeHttpUrl("http://example.com")).toBe("http://example.com/");
  });

  it("trims surrounding whitespace before parsing", () => {
    expect(safeHttpUrl("  https://example.com/x  ")).toBe("https://example.com/x");
  });

  it("rejects javascript: URIs (the XSS vector)", () => {
    expect(safeHttpUrl("javascript:alert(document.domain)")).toBeUndefined();
    // Case / whitespace variants the URL parser still normalises to javascript:.
    expect(safeHttpUrl("JavaScript:alert(1)")).toBeUndefined();
    expect(safeHttpUrl("  javascript:alert(1)  ")).toBeUndefined();
  });

  it("rejects data: and vbscript: schemes", () => {
    expect(safeHttpUrl("data:text/html,<script>alert(1)</script>")).toBeUndefined();
    expect(safeHttpUrl("data:image/png;base64,AAAA")).toBeUndefined();
    expect(safeHttpUrl("vbscript:msgbox(1)")).toBeUndefined();
  });

  it("rejects ar:// (not directly loadable as an http(s) resource)", () => {
    expect(safeHttpUrl("ar://k1QM4n_Tf3-xampleId")).toBeUndefined();
  });

  it("rejects relative paths and bare strings", () => {
    expect(safeHttpUrl("/notes/Page")).toBeUndefined();
    expect(safeHttpUrl("arweave.net/abc")).toBeUndefined();
    expect(safeHttpUrl("not a url")).toBeUndefined();
  });

  it("rejects empty / whitespace-only / non-string input", () => {
    expect(safeHttpUrl("")).toBeUndefined();
    expect(safeHttpUrl("   ")).toBeUndefined();
    expect(safeHttpUrl(undefined)).toBeUndefined();
    expect(safeHttpUrl(null)).toBeUndefined();
    expect(safeHttpUrl(42)).toBeUndefined();
    expect(safeHttpUrl({})).toBeUndefined();
  });
});
