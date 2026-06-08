// Text / aria / route selector helpers (M16.2).
//
// The app ships ZERO `data-testid`s today (only 6 aria-labels), so anchors are
// on-screen text and roles. M16.3 / M16.4 may harden the most brittle anchors
// with testids (see the "M16.2a" carry-forward in milestone-feedback/M16.2.md);
// `byTestIdOrText` lets a spec prefer a testid the moment one is added without
// a rewrite.

import { type Locator, type Page } from "@playwright/test";

/** Hash routes (the app uses `useStrictHashLocation`). */
export const routes = {
  home: "/#/",
  publish: "/#/publish",
  listings: "/#/listings",
  listing: (idx: number | string) => `/#/listings/${idx}`,
  account: "/#/account",
  accountPublished: "/#/account/published",
  accountPurchased: "/#/account/purchased",
} as const;

/** Matches an EIP-55 / lowercase 0x address anywhere in a string. */
export const ADDRESS_RE = /0x[a-fA-F0-9]{40}/;

/** Publish-page "Derive burner" CTA (inline gate variant). */
export function deriveBurnerButton(page: Page): Locator {
  return page.getByRole("button", { name: /derive burner/i });
}

/** Publish-page burner-ready success strip (rendered once a burner is cached
 *  on an FHE-write chain). */
export function burnerReadyStrip(page: Page): Locator {
  return page.getByText(/burner ready:/i);
}

/** Account sub-route tab links (real wouter routes, not useState tabs). */
export function accountTab(page: Page, which: "published" | "purchased"): Locator {
  return page.getByRole("tab", { name: new RegExp(which, "i") });
}

/** Prefer a `data-testid` if present, else fall back to visible text. Lets the
 *  case suites adopt testids incrementally. */
export function byTestIdOrText(page: Page, testId: string, text: string | RegExp): Locator {
  return page.locator(`[data-testid="${testId}"]`).or(page.getByText(text));
}
