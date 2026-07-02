// IndexedDB store for in-flight publish jobs. Created by the M11 pre-flight
// orchestrator BEFORE the wallet prompt and consumed by M14 to resume uploads
// after a tab close or reload between the on-chain commit and the four-data-item
// Turbo upload.
//
// The raw AES key MUST NOT be persisted here (M5 carry-forward). `/private.enc`
// already lives inside the signed `dataItems.privateEnc` payload; the key itself
// only survives as the on-chain FHE handle + the M15 `userDecrypt` output.
// Caching it here would break the "wallet-derivable + on-chain ACL" recovery
// invariant.

import { type UseStore, createStore, del, entries, get, set } from "idb-keyval";
import type { Address, Hex } from "viem";

const DB_NAME = "infodex-publish";
const STORE_NAME = "pending-uploads";

let cachedStore: UseStore | null = null;

function store(): UseStore {
  if (!cachedStore) cachedStore = createStore(DB_NAME, STORE_NAME);
  return cachedStore;
}

/** Test-only — drop the cached store handle so a fresh `createStore` picks up
 *  a per-test `fake-indexeddb` global rewire, and so the survives-reload test
 *  can simulate a page reload without resetting the backing IDB factory. */
export function _resetStoreForTesting(): void {
  cachedStore = null;
}

export type PendingUploadStatus = "preflight" | "committed" | "uploading";

/** Signed ANS-104 data-item bytes (M8 `SignedDataItem.signedBytes`) stored as
 *  plain `Uint8Array`, NOT `Blob`. WebKit backs IDB `Blob`s with separate
 *  on-disk files and throws `NotFoundError` ("The object can not be found
 *  here.") reading them back in iOS in-app webviews (wallet dapp browsers)
 *  after the webview was suspended for the native signing sheet — bricking
 *  the upload phase. A `Uint8Array` is structured-cloned inline into the
 *  record, so it can't be purged out from under a read, and binary bytes
 *  carry none of the base64/hex string blow-up that originally motivated
 *  Blob (M10 scope). `upload.ts` still reads legacy `Blob` rows. */
export interface SignedDataItemRefs {
  readonly publicMd: Uint8Array;
  readonly privateEnc: Uint8Array;
  readonly metaEvidence: Uint8Array;
  readonly manifest: Uint8Array;
}

export interface PendingUpload {
  /** IDB primary key. Callers typically pass `manifestId` for
   *  one-row-per-listing semantics, but any unique string is valid. */
  readonly id: string;
  readonly walletAddr: Address;
  readonly chainId: number;
  readonly burnerAddr: Address;
  readonly proxyAddr: Address;
  /** bytes32 hex — value committed on-chain as `Listing.manifestId`. */
  readonly manifestId: Hex;
  /** 12-byte hex — the on-chain `Listing.iv`. Persisted so recovery / resume
   *  can re-encrypt from scratch without re-deriving. */
  readonly ivHex: Hex;
  readonly dataItems: SignedDataItemRefs;
  /** Form values the orchestrator needs to resume publishing. Open-typed at
   *  this layer; M11 / M14 own the concrete shape. */
  readonly formArgs: Readonly<Record<string, unknown>>;
  readonly status: PendingUploadStatus;
  /** Unix ms. */
  readonly createdAt: number;
}

export async function put(entry: PendingUpload): Promise<void> {
  await set(entry.id, entry, store());
}

/** Read a single row by id. Returns `undefined` if the row was deleted or
 *  never written. M14 `runUploads` / `resumeUpload` thread this directly,
 *  rather than scanning via `getByWalletChain`. */
export async function getById(id: string): Promise<PendingUpload | undefined> {
  return get<PendingUpload>(id, store());
}

export async function getByWalletChain(filter: {
  walletAddr: Address;
  chainId: number;
}): Promise<PendingUpload[]> {
  const targetWallet = filter.walletAddr.toLowerCase();
  const all = await entries<string, PendingUpload>(store());
  return all
    .map(([, row]) => row)
    .filter(
      (row) =>
        row.walletAddr.toLowerCase() === targetWallet &&
        row.chainId === filter.chainId,
    );
}

export async function deletePending(id: string): Promise<void> {
  await del(id, store());
}

export async function markStatus(
  id: string,
  status: PendingUploadStatus,
): Promise<void> {
  const existing = await get<PendingUpload>(id, store());
  if (!existing) {
    throw new Error(`pending-uploads: no row with id ${JSON.stringify(id)}`);
  }
  await set(id, { ...existing, status }, store());
}

/** Read-modify-write a row by id. The patcher receives the current row and
 *  must return its replacement; throws if the row does not exist. Used by
 *  M12 to write `formArgs.topUpTxId` / `formArgs.topUpSignedTxBytes` into the
 *  existing IDB entry after broadcasting the standalone Turbo top-up tx,
 *  without having to re-implement the read-merge-write dance at every site. */
export async function update(
  id: string,
  patcher: (existing: PendingUpload) => PendingUpload,
): Promise<void> {
  const existing = await get<PendingUpload>(id, store());
  if (!existing) {
    throw new Error(`pending-uploads: no row with id ${JSON.stringify(id)}`);
  }
  await set(id, patcher(existing), store());
}
