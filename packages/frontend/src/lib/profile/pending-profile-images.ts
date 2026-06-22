// IndexedDB store for profile images uploaded to Arweave but not yet committed
// into the on-chain profile manifest (M23.11). Mirrors
// `src/lib/publish/pending-uploads.ts`'s `idb-keyval` store pattern, but in its
// OWN database (`"infodex-profile-images"`), NOT the publish flow's
// `"infodex-publish"`. idb-keyval's `createStore` opens the DB with no version
// and creates the store only inside `onupgradeneeded`, so a second `createStore`
// on an existing DB never adds its store (it would throw "object store not
// found" on first use). Each `createStore` therefore needs its own DB name.
//
// Crash-durability: the row is written the INSTANT `uploadDataItem` returns —
// before the URL is even placed in the form field — so a reload after a paid (or
// free) Turbo upload but before the profile is saved does not silently burn the
// upload. On the next editor open, `getByOwner` re-surfaces the orphaned URL and
// prefills the field; saving the profile (`setProfileManifest`) deletes the row.
//
// Only a PUBLIC Arweave id/url is persisted — never a secret (consistent with
// the pending-uploads "never persist the AES key" rule). The image bytes
// themselves already live immutably on Arweave once uploaded.

import { type UseStore, createStore, del, entries, get, set } from "idb-keyval";
import type { Address } from "viem";

const DB_NAME = "infodex-profile-images";
const STORE_NAME = "pending-profile-images";

let cachedStore: UseStore | null = null;

function store(): UseStore {
  if (!cachedStore) cachedStore = createStore(DB_NAME, STORE_NAME);
  return cachedStore;
}

/** Test-only — drop the cached store handle so a fresh `createStore` picks up a
 *  per-test `fake-indexeddb` global rewire (mirrors pending-uploads.ts). */
export function _resetStoreForTesting(): void {
  cachedStore = null;
}

export type ProfileImageKind = "avatar" | "backdrop";

export interface PendingProfileImage {
  /** IDB primary key — `${walletAddr.toLowerCase()}:${chainId}:${kind}`, so a
   *  re-upload of the same slot overwrites rather than orphaning the previous. */
  readonly id: string;
  readonly walletAddr: Address;
  readonly chainId: number;
  readonly kind: ProfileImageKind;
  /** Bare ANS-104 data-item id. */
  readonly arweaveId: string;
  /** Convenience `https://arweave.net/<id>` URL written into the form field. */
  readonly url: string;
  /** Unix ms. */
  readonly createdAt: number;
}

/** Deterministic key for an owner's image slot — one row per
 *  `{wallet, chain, kind}` so re-uploading replaces the prior pending row. */
export function profileImageKey(args: {
  walletAddr: Address;
  chainId: number;
  kind: ProfileImageKind;
}): string {
  return `${args.walletAddr.toLowerCase()}:${args.chainId}:${args.kind}`;
}

export async function put(entry: PendingProfileImage): Promise<void> {
  await set(entry.id, entry, store());
}

/** Read a single row by id. `undefined` if deleted or never written. */
export async function getById(id: string): Promise<PendingProfileImage | undefined> {
  return get<PendingProfileImage>(id, store());
}

/** All pending image rows for an owner on a chain (at most one avatar + one
 *  backdrop). Used on editor open to recover orphaned uploads. */
export async function getByOwner(filter: {
  walletAddr: Address;
  chainId: number;
}): Promise<PendingProfileImage[]> {
  const targetWallet = filter.walletAddr.toLowerCase();
  const all = await entries<string, PendingProfileImage>(store());
  return all
    .map(([, row]) => row)
    .filter(
      (row) => row.walletAddr.toLowerCase() === targetWallet && row.chainId === filter.chainId
    );
}

export async function deletePending(id: string): Promise<void> {
  await del(id, store());
}
