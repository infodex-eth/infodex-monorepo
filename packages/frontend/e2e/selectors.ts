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

// ───────────────────────── M16.3 anchors ─────────────────────────
// All strings are verbatim from the shipped components (no data-testids
// existed pre-M16.3; M16.3 added exactly two — `stake-input`, `rating-select`
// — for the only controls that can't be driven by placeholder/role/text).

/** Publish StatusPanel — the 7-item phase checklist (status-panel.tsx:55-63).
 *  Every label is in the DOM from the first non-idle phase; the active one is
 *  bold and completed ones get a ✓. */
export const PUBLISH_STEPS = {
  preflight: "Encrypting & signing (pre-flight)",
  walletPopup: "Pay-from-wallet popup",
  broadcasting: "Broadcasting commit batch",
  crediting: "Crediting Turbo balance",
  committed: "Committed on-chain",
  uploading: "Uploading Arweave data items",
  live: "Live on Arweave",
} as const;

/** Final success banner copy (status-panel.tsx:211, inside `.alert-success`). */
export const PUBLISH_DONE = "Listing published.";

export function publishDone(page: Page): Locator {
  return page.getByText(PUBLISH_DONE);
}

/** Publish-prerequisites overlay: role="dialog" aria-label="Publish
 *  prerequisites" (burner-gate.tsx:88-89). Present in the not-connected,
 *  FHE-disabled, and not-yet-derived states; GONE once a burner is cached. */
export function publishPrereqDialog(page: Page): Locator {
  return page.getByRole("dialog", { name: "Publish prerequisites" });
}

/** Global PendingUploadsBanner "Resume upload(s)" button (pending-uploads-
 *  banner.tsx:192 — singular/plural). */
export function resumeUploadsButton(page: Page): Locator {
  return page.getByRole("button", { name: /^Resume upload/i });
}

/** Publish-form field handles (publish.tsx). Title/price/description are
 *  unique by placeholder; the private file is the only `.file-input`; the
 *  stake input carries the lone `data-testid`. */
export const publishForm = {
  title: (p: Page) => p.getByPlaceholder("Short, descriptive title"),
  price: (p: Page) => p.getByPlaceholder("9.99"),
  description: (p: Page) => p.getByPlaceholder(/Tell buyers what they get/i),
  privateFile: (p: Page) => p.locator('input.file-input[type="file"]').first(),
  stake: (p: Page) => p.locator('[data-testid="stake-input"]'),
  useSuggestedStake: (p: Page) => p.getByRole("button", { name: "Use suggested" }),
  submit: (p: Page) => p.getByRole("button", { name: /^Publish(ing)?/ }),
} as const;

/** Buy panel (buy-panel.tsx) — buyer happy-path controls. */
export const buyPanel = {
  buyButton: (p: Page) => p.getByRole("button", { name: /^Buy( \(free\)| for )/ }),
  unlockButton: (p: Page) => p.getByRole("button", { name: "Unlock access" }),
  receiveButton: (p: Page) => p.getByRole("button", { name: "Receive content" }),
  ratingSelect: (p: Page) => p.locator('[data-testid="rating-select"]'),
  approveButton: (p: Page) => p.getByRole("button", { name: "Approve & release" }),
  decryptedBanner: (p: Page) => p.getByText(/Decrypted ✓/),
  completedBanner: (p: Page) => p.getByText(/Completed ✓/),
} as const;

/** Account → Published stake-control buttons (my-listings-section.tsx). */
export const stakeControls = {
  topUpInput: (p: Page) => p.getByPlaceholder("0.01"),
  topUpButton: (p: Page) => p.getByRole("button", { name: "Top up stake" }),
  delistButton: (p: Page) => p.getByRole("button", { name: "Delist" }),
  relistButton: (p: Page) => p.getByRole("button", { name: "Re-list with different stake" }),
  relistSubmit: (p: Page) => p.getByRole("button", { name: /^Re-list$/ }),
  finishUploadButton: (p: Page) => p.getByRole("button", { name: "Finish upload" }),
} as const;

/** Account → Purchased row CTAs (purchased-listings-section.tsx). */
export const purchasedRow = {
  refresh: (p: Page) => p.getByRole("button", { name: "Refresh" }),
  receiveApprove: (p: Page) => p.getByRole("link", { name: "Receive / Approve" }),
  reDownload: (p: Page) => p.getByRole("link", { name: "Re-download" }),
} as const;

/** Court dispute-row entry button (dispute-row-actions.tsx:172). */
export function raiseDisputeButton(page: Page): Locator {
  return page.getByRole("button", { name: "Raise dispute" });
}

/** Account → Published row container (M16.3 testid) — scope per-listing
 *  controls so multiple rows (incl. leftovers from prior runs) don't collide. */
export function ownedRow(page: Page, listingIdx: bigint | number): Locator {
  return page.locator(`[data-testid="listing-row-${listingIdx}"]`);
}

/** Account → Purchased row container (M16.3 testid). */
export function purchasedRowBox(page: Page, listingIdx: bigint | number): Locator {
  return page.locator(`[data-testid="purchased-row-${listingIdx}"]`);
}
