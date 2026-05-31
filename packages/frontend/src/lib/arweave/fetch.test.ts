// Tests for src/lib/arweave/fetch.ts — the gateway-fallback fetch.
//
// Invariants:
// - arweave.net is tried first; a success there short-circuits (turbo is
//   never queried).
// - A 404, a network error, or a per-gateway timeout against arweave.net
//   falls through to turbo-gateway.com.
// - If every gateway fails, an AggregateError is thrown.
// - A caller-supplied aborted signal is an intentional cancellation: it
//   throws AbortError and does NOT fall through to the next gateway.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ARWEAVE_GATEWAY_TIMEOUT_MS,
  ARWEAVE_GATEWAYS,
} from "./gateways";
import { fetchWithGatewayFallback, manifestExists } from "./fetch";

const MANIFEST = ("0x" + "ab".repeat(32)) as `0x${string}`;
const [PRIMARY, FALLBACK] = ARWEAVE_GATEWAYS;

function okResponse(body = "ok"): Response {
  return {
    ok: true,
    status: 200,
    text: async () => body,
    json: async () => ({ body }),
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

describe("fetchWithGatewayFallback", () => {
  it("returns the primary (arweave.net) response without querying turbo on success", async () => {
    fetchMock.mockResolvedValueOnce(okResponse("primary"));

    const res = await fetchWithGatewayFallback(MANIFEST, "public.md");

    expect(await res.text()).toBe("primary");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain(PRIMARY);
    expect(fetchMock.mock.calls[0][0]).toContain("/public.md");
  });

  it("falls back to turbo-gateway.com when arweave.net 404s", async () => {
    fetchMock.mockResolvedValueOnce(notOk(404)).mockResolvedValueOnce(okResponse("fromTurbo"));

    const res = await fetchWithGatewayFallback(MANIFEST);

    expect(await res.text()).toBe("fromTurbo");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain(PRIMARY);
    expect(fetchMock.mock.calls[1][0]).toContain(FALLBACK);
  });

  it("falls back when arweave.net throws a network error", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(okResponse("recovered"));

    const res = await fetchWithGatewayFallback(MANIFEST);

    expect(await res.text()).toBe("recovered");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("falls back when the primary hangs past the per-gateway timeout", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      )
      .mockResolvedValueOnce(okResponse("afterTimeout"));

    const promise = fetchWithGatewayFallback(MANIFEST);
    await vi.advanceTimersByTimeAsync(ARWEAVE_GATEWAY_TIMEOUT_MS + 1);
    const res = await promise;

    expect(await res.text()).toBe("afterTimeout");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws an AggregateError when every gateway fails", async () => {
    fetchMock.mockResolvedValue(notOk(500));

    await expect(fetchWithGatewayFallback(MANIFEST)).rejects.toBeInstanceOf(AggregateError);
    expect(fetchMock).toHaveBeenCalledTimes(ARWEAVE_GATEWAYS.length);
  });

  it("does not fall through on a caller-initiated abort", async () => {
    const res = fetchWithGatewayFallback(MANIFEST, undefined, {
      signal: AbortSignal.abort(),
    });

    await expect(res).rejects.toThrow(/abort/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("manifestExists", () => {
  it("returns true when a gateway serves the manifest (200)", async () => {
    fetchMock.mockResolvedValueOnce(okResponse("manifest"));

    expect(await manifestExists(MANIFEST)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain(PRIMARY);
  });

  it("returns false when every gateway 404s (AggregateError swallowed)", async () => {
    fetchMock.mockResolvedValue(notOk(404));

    expect(await manifestExists(MANIFEST)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(ARWEAVE_GATEWAYS.length);
  });
});
