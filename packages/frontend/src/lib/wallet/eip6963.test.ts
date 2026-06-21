import { describe, expect, it } from "vitest";

import { getProviderByRdns, getProviders } from "./eip6963";

// The store registers its `eip6963:announceProvider` listener at import time, so
// we drive it with real synthetic events (happy-dom provides window/CustomEvent).
function announce(rdns: string, name: string): EIP6963ProviderDetail {
  const detail: EIP6963ProviderDetail = {
    info: {
      uuid: `uuid-${rdns}`,
      name,
      icon: "data:image/svg+xml;base64,PHN2Zy8+",
      rdns,
    },
    provider: { request: async () => null },
  };
  window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail }));
  return detail;
}

describe("eip6963 provider store", () => {
  it("collects an announced provider and resolves it by rdns", () => {
    const detail = announce("io.test.alpha", "Alpha Wallet");
    expect(getProviders()).toContain(detail);
    expect(getProviderByRdns("io.test.alpha")).toBe(detail);
  });

  it("dedupes repeat announcements by rdns (first wins)", () => {
    announce("io.test.beta", "Beta Wallet");
    const afterFirst = getProviders().filter(
      (d) => d.info.rdns === "io.test.beta",
    ).length;
    announce("io.test.beta", "Beta Wallet (again)");
    const afterSecond = getProviders().filter(
      (d) => d.info.rdns === "io.test.beta",
    ).length;

    expect(afterFirst).toBe(1);
    expect(afterSecond).toBe(1);
    expect(getProviderByRdns("io.test.beta")?.info.name).toBe("Beta Wallet");
  });

  it("keeps multiple distinct wallets", () => {
    announce("io.test.gamma", "Gamma Wallet");
    announce("io.test.delta", "Delta Wallet");
    expect(getProviderByRdns("io.test.gamma")?.info.name).toBe("Gamma Wallet");
    expect(getProviderByRdns("io.test.delta")?.info.name).toBe("Delta Wallet");
  });

  it("returns undefined for an unknown rdns", () => {
    expect(getProviderByRdns("io.test.does-not-exist")).toBeUndefined();
  });
});
