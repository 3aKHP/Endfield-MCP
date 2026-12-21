/**
 * Re-export of store-kind isolation and path-distinctness guards from
 * `store/storeKind.ts` so existing `artwork/` callers keep working cleanly.
 */

export {
  STORE_KIND_FILE,
  StoreKindMismatchError,
  assertDistinctStorePaths,
  assertNotSymlink,
  assertNotSymlinkSync,
  assertStoreKind,
  lstatNotSymlink,
  type AssertStoreKindOptions,
  type StoreKind,
} from "../store/storeKind.js";
