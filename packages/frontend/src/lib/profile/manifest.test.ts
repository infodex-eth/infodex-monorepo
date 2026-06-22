// Tests for parseProfileManifest — the single sanitiser for untrusted publisher
// profile JSON (run on both read and write). Security properties:
//   - avatar/backdrop are restricted to Arweave permaweb URLs, so a hand-crafted
//     manifest can't point them at an arbitrary host (viewer-IP-leak / tracking
//     pixel via an auto-loaded `<img src>`);
//   - links[].url accepts any http(s) URL (external profile links are intentional
//     and render as `<a>`, not `<img>`);
//   - every script-bearing scheme (javascript:/data:) is dropped.

import { describe, expect, it } from "vitest";

import { parseProfileManifest } from "./manifest";

describe("parseProfileManifest — avatar/backdrop (permaweb-only)", () => {
  it("keeps arweave.net and turbo-gateway.com image URLs", () => {
    const m = parseProfileManifest({
      avatarUrl: "https://arweave.net/abc123",
      backdropUrl: "https://turbo-gateway.com/raw/def456",
    });
    expect(m.avatarUrl).toBe("https://arweave.net/abc123");
    expect(m.backdropUrl).toBe("https://turbo-gateway.com/raw/def456");
  });

  it("accepts an arweave.net sandbox subdomain", () => {
    const m = parseProfileManifest({ avatarUrl: "https://abc.arweave.net/xyz" });
    expect(m.avatarUrl).toBe("https://abc.arweave.net/xyz");
  });

  it("drops a remote (non-permaweb) avatar/backdrop — the IP-leak vector", () => {
    const m = parseProfileManifest({
      avatarUrl: "https://evil.example/pixel.png",
      backdropUrl: "https://cdn.imgur.com/x.jpg",
    });
    expect(m.avatarUrl).toBeUndefined();
    expect(m.backdropUrl).toBeUndefined();
  });

  it("drops a javascript: avatar (defanged before the permaweb check)", () => {
    const m = parseProfileManifest({ avatarUrl: "javascript:alert(document.domain)" });
    expect(m.avatarUrl).toBeUndefined();
  });

  it("rejects a host that only spoofs arweave.net as a subdomain of evil", () => {
    const m = parseProfileManifest({ avatarUrl: "https://arweave.net.evil.com/x" });
    expect(m.avatarUrl).toBeUndefined();
  });
});

describe("parseProfileManifest — links (any http(s))", () => {
  it("keeps an arbitrary http(s) external link (normalised)", () => {
    const m = parseProfileManifest({ links: [{ label: "site", url: "https://example.com" }] });
    expect(m.links).toEqual([{ label: "site", url: "https://example.com/" }]);
  });

  it("drops a link whose URL is unsafe (javascript:)", () => {
    const m = parseProfileManifest({ links: [{ label: "x", url: "javascript:alert(1)" }] });
    expect(m.links).toBeUndefined();
  });
});

describe("parseProfileManifest — fault tolerance", () => {
  it("yields an empty-but-valid manifest from garbage input", () => {
    const m = parseProfileManifest(null);
    expect(m.v).toBe(1);
    expect(m.avatarUrl).toBeUndefined();
    expect(m.backdropUrl).toBeUndefined();
    expect(m.links).toBeUndefined();
  });
});
