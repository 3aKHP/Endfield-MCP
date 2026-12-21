/**
 * Public facade for the on-disk artwork asset store.
 *
 * Keeps an acyclic module graph:
 *   `constants.ts` -> `storeObjects.ts` -> `storeCore.ts` -> `storeOps.ts` -> `store.ts`.
 */

export {
  VALID_CAS_FILE_RE,
  VALID_CAS_KEY_RE,
  VALID_CAS_SHARD_RE,
} from "./constants.js";
export {
  TX_INTENT_FILE,
  writeTxIntent,
  type ArtworkTxIntent,
  type ArtworkTxIntentInput,
} from "./leases.js";
export {
  STORE_SUBDIRS,
  createImmutableGenerationDirName,
  createTxDir,
  ensureArtworkStoreLayout,
  generationDirName,
  isValidGenerationDirName,
  loadInstalledGeneration,
  matchesGenerationDirName,
  readArtworkState,
  readSyncedManifest,
  resolveEffectiveGenerationDirName,
  resolvePinnedDirNames,
  resolvePinnedGenerationDirNames,
  writeArtworkStateAtomic,
  type ArtworkStoreState,
  type ArtworkSubscriptions,
  type InstalledArtworkGeneration,
} from "./storeCore.js";
export {
  assertSafeCasObjectPath,
  checkArtworkDiskSpace,
  collectSyncedObjects,
  commitStagedObjectsToCas,
  estimateSyncDiskNeed,
  objectPathFor,
  objectRelativeKey,
  scanPhysicalObjects,
  stageCasObject,
  verifyRequiredCasObjects,
  writeCasObject,
  type ArtworkSyncedEntry,
  type ArtworkSyncedFile,
  type SyncedObjectDescriptor,
} from "./storeObjects.js";
export {
  assertSafeExportDestination,
  exportArtworkFromStore,
  measureArtworkDiskUsage,
  rollbackArtworkStore,
  verifyArtworkStore,
  verifySyncedObjects,
  type ArtworkDiskAccounting,
  type ArtworkDiskUsage,
  type ArtworkExportResult,
  type ArtworkVerifyResult,
} from "./storeOps.js";
