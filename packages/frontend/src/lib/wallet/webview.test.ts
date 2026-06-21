import { describe, expect, it } from "vitest";

import { isInAppBrowser, isMobile } from "./webview";

const UA = {
  iphoneSafari:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
  androidChrome:
    "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
  metamaskIos:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) MetaMaskMobile/7.28.0 Mobile/15E148",
  coinbaseIos:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CoinbaseWallet/2 Mobile/15E148",
  desktopChrome:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  desktopSafari:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
} as const;

describe("isMobile", () => {
  it("is true on phones", () => {
    expect(isMobile(UA.iphoneSafari)).toBe(true);
    expect(isMobile(UA.androidChrome)).toBe(true);
    expect(isMobile(UA.metamaskIos)).toBe(true);
  });

  it("is false on desktop", () => {
    expect(isMobile(UA.desktopChrome)).toBe(false);
    expect(isMobile(UA.desktopSafari)).toBe(false);
  });
});

describe("isInAppBrowser", () => {
  it("detects wallet in-app browsers", () => {
    expect(isInAppBrowser(UA.metamaskIos)).toBe(true);
    expect(isInAppBrowser(UA.coinbaseIos)).toBe(true);
  });

  it("does not flag full browsers", () => {
    expect(isInAppBrowser(UA.iphoneSafari)).toBe(false);
    expect(isInAppBrowser(UA.androidChrome)).toBe(false);
    expect(isInAppBrowser(UA.desktopChrome)).toBe(false);
  });
});
