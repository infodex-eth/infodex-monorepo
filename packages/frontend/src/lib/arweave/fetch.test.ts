// Tests for src/lib/arweave/fetch.ts — serve-by-id + raced manifest resolution.
//
// Invariants:
// - `fetchByIdRaw` hits `<gateway>/raw/<id>`, retries non-ok with back-off, and
//   throws an AggregateError once attempts are exhausted. An already-aborted
//   caller signal short-circuits without fetching.
// - `fetchManifestContent` races the settled (arweave.net manifest-path) leg
//   against one client-side serve-by-id leg PER `SERVE_BY_ID_GATEWAYS` entry
//   (turbo-gateway.com + arweave.net). A fresh upload (settled 404) resolves via
//   turbo-gateway.com's optimistic cache; if turbo-gateway.com is degraded the
//   arweave.net serve-by-id leg still resolves (the whole point of fanning out);
//   settled content resolves via the arweave.net manifest-path. If every leg
//   fails it throws AggregateError.
// - `manifestExists` maps that to a boolean.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PRIMARY_ARWEAVE_GATEWAY,
  SERVE_BY_ID_BACKOFF_BASE_MS,
  SERVE_BY_ID_GATEWAYS,
} from "./gateways";
import {
  fetchByIdRaw,
  fetchManifestContent,
  fetchPublicMd,
  isPermawebUrl,
  manifestExists,
  parseArweaveId,
} from "./fetch";

const MANIFEST = ("0x" + "ab".repeat(32)) as `0x${string}`;

// Path manifest the serve-by-id resolver fetches + parses by id.
const MANIFEST_JSON = {
  manifest: "arweave/paths",
  version: "0.2.0",
  index: { path: "metaEvidence.json" },
  paths: {
    "public.md": { id: "CHILD_PUBLIC" },
    "private.enc": { id: "CHILD_ENC" },
    "metaEvidence.json": { id: "CHILD_META" },
  },
};

function okText(body: string): Response {
  return {
    ok: true,
    status: 200,
    text: async () => body,
    json: async () => JSON.parse(body),
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  } as unknown as Response;
}

function okJson(obj: unknown): Response {
  const body = JSON.stringify(obj);
  return {
    ok: true,
    status: 200,
    json: async () => obj,
    text: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  } as unknown as Response;
}

function notOk(status: number): Response {
  return { ok: false, status } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("fetchByIdRaw", () => {
  it("fetches /raw/<id> from the first serve-by-id gateway and returns on 200", async () => {
    fetchMock.mockResolvedValueOnce(okText("data"));

    const res = await fetchByIdRaw("ABC");

    expect(await res.text()).toBe("data");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${SERVE_BY_ID_GATEWAYS[0]}/raw/ABC`);
  });

  it("targets a custom gateway base when given one", async () => {
    fetchMock.mockResolvedValueOnce(okText("data"));

    await fetchByIdRaw("ABC", { gateway: PRIMARY_ARWEAVE_GATEWAY });

    expect(fetchMock.mock.calls[0][0]).toBe(`${PRIMARY_ARWEAVE_GATEWAY}/raw/ABC`);
  });

  it("retries a non-ok response (e.g. 503 cache warm-up) then resolves", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(notOk(503)).mockResolvedValueOnce(okText("recovered"));

    const p = fetchByIdRaw("ABC", { maxAttempts: 3 });
    await vi.advanceTimersByTimeAsync(SERVE_BY_ID_BACKOFF_BASE_MS + 50);

    await expect(p.then((r) => r.text())).resolves.toBe("recovered");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws an AggregateError once attempts are exhausted", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(notOk(503));

    const p = fetchByIdRaw("ABC", { maxAttempts: 2 });
    p.catch(() => {}); // avoid an unhandled rejection while advancing timers
    await vi.advanceTimersByTimeAsync(SERVE_BY_ID_BACKOFF_BASE_MS + 50);

    await expect(p).rejects.toBeInstanceOf(AggregateError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("short-circuits on an already-aborted signal without fetching", async () => {
    await expect(fetchByIdRaw("ABC", { signal: AbortSignal.abort() })).rejects.toThrow(/abort/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("fetchManifestContent (race)", () => {
  it("fresh upload: settled 404s, turbo-gateway.com serve-by-id wins", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("turbo-gateway.com/raw/")) {
        return url.includes("CHILD_PUBLIC") ? okText("fresh-public") : okJson(MANIFEST_JSON);
      }
      if (url.includes("arweave.net/raw/")) return okJson({}); // not propagated → fast-failing loser
      if (url.includes("arweave.net")) return notOk(404); // settled manifest-path not propagated
      throw new Error(`unexpected url: ${url}`);
    });

    const res = await fetchManifestContent(MANIFEST, "public.md");
    expect(await res.text()).toBe("fresh-public");
  });

  it("resilience: turbo-gateway.com 503s, arweave.net serve-by-id resolves", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("turbo-gateway.com/raw/")) return notOk(503); // degraded gateway — loses + aborts
      if (url.includes("arweave.net/raw/")) {
        return url.includes("CHILD_PUBLIC") ? okText("arweave-raw-public") : okJson(MANIFEST_JSON);
      }
      if (url.includes("arweave.net")) return notOk(404); // settled manifest-path not propagated yet
      throw new Error(`unexpected url: ${url}`);
    });

    // The single-gateway design would have died with turbo-gateway.com here.
    const res = await fetchManifestContent(MANIFEST, "public.md");
    expect(await res.text()).toBe("arweave-raw-public");
  });

  it("settled content: arweave.net manifest-path wins over the serve-by-id legs", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("turbo-gateway.com/raw/")) {
        return url.includes("CHILD_PUBLIC") ? okText("instant-public") : okJson(MANIFEST_JSON);
      }
      if (url.includes("arweave.net/raw/")) {
        return url.includes("CHILD_PUBLIC") ? okText("arweave-raw-public") : okJson(MANIFEST_JSON);
      }
      if (url.includes("arweave.net")) return okText("settled-public");
      throw new Error(`unexpected url: ${url}`);
    });

    const res = await fetchManifestContent(MANIFEST, "public.md");
    // Settled resolves in fewer hops (no manifest fetch + parse), so it wins.
    expect(await res.text()).toBe("settled-public");
  });

  it("throws AggregateError when every leg fails", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      // Serve-by-id manifest fetches return 200 but are not path manifests → the
      // client-side resolver fails fast (no retry storm).
      if (url.includes("/raw/")) return okJson({});
      if (url.includes("arweave.net")) return notOk(404); // settled manifest-path
      throw new Error(`unexpected url: ${url}`);
    });

    await expect(fetchManifestContent(MANIFEST, "public.md")).rejects.toBeInstanceOf(AggregateError);
  });

  it("propagates the path into the typed fetchPublicMd wrapper", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("turbo-gateway.com/raw/")) {
        return url.includes("CHILD_PUBLIC") ? okText("# md") : okJson(MANIFEST_JSON);
      }
      if (url.includes("arweave.net/raw/")) return okJson({});
      if (url.includes("arweave.net")) return notOk(404);
      throw new Error(`unexpected url: ${url}`);
    });

    await expect(fetchPublicMd(MANIFEST)).resolves.toBe("# md");
  });
});

describe("parseArweaveId", () => {
  // A representative 43-char base64url data-item id.
  const ID = "k1QM4n_Tf3-xampleIdAbc123def456GHI789jkl0MN";

  it("returns a bare id unchanged", () => {
    expect(parseArweaveId(ID)).toBe(ID);
  });

  it("strips a full https://arweave.net/<id> gateway URL", () => {
    expect(parseArweaveId(`https://arweave.net/${ID}`)).toBe(ID);
  });

  it("strips an ar://<id> scheme", () => {
    expect(parseArweaveId(`ar://${ID}`)).toBe(ID);
  });

  it("keeps only the first segment of <id>/<path>", () => {
    expect(parseArweaveId(`${ID}/metaEvidence.json`)).toBe(ID);
  });

  it("strips both the gateway origin and a trailing /<path>", () => {
    expect(parseArweaveId(`https://arweave.net/${ID}/public.md`)).toBe(ID);
  });

  it("drops a query string / hash and trims surrounding whitespace", () => {
    expect(parseArweaveId(`  https://arweave.net/${ID}?x=1#frag  `)).toBe(ID);
    expect(parseArweaveId(`ar://${ID}/child?y=2`)).toBe(ID);
  });
});

describe("isPermawebUrl", () => {
  const ID = "k1QM4n_Tf3-xampleIdAbc123def456GHI789jkl0MN";

  it("accepts the serve-by-id gateway hosts", () => {
    for (const gateway of SERVE_BY_ID_GATEWAYS) {
      expect(isPermawebUrl(`${gateway}/${ID}`)).toBe(true);
    }
  });

  it("accepts arweave.net sandbox subdomains and ar:// URIs", () => {
    expect(isPermawebUrl(`https://abc123.arweave.net/${ID}`)).toBe(true);
    expect(isPermawebUrl(`ar://${ID}`)).toBe(true);
  });

  it("rejects third-party / non-permaweb URLs", () => {
    expect(isPermawebUrl("https://example.com/avatar.png")).toBe(false);
    expect(isPermawebUrl("https://cdn.imgur.com/x.jpg")).toBe(false);
    expect(isPermawebUrl("https://notarweave.net.evil.com/x")).toBe(false);
  });

  it("returns false for malformed input instead of throwing", () => {
    expect(isPermawebUrl("not a url")).toBe(false);
    expect(isPermawebUrl("")).toBe(false);
  });
});

describe("manifestExists", () => {
  it("returns true when a gateway serves the manifest", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/raw/")) return okJson(MANIFEST_JSON);
      if (url.includes("arweave.net")) return okJson(MANIFEST_JSON);
      throw new Error(`unexpected url: ${url}`);
    });

    expect(await manifestExists(MANIFEST)).toBe(true);
  });

  it("returns false when every leg fails", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/raw/")) return okJson({}); // not a manifest → fast fail
      if (url.includes("arweave.net")) return notOk(404);
      throw new Error(`unexpected url: ${url}`);
    });

    expect(await manifestExists(MANIFEST)).toBe(false);
  });
});
