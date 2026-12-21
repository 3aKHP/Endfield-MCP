/**
 * Re-export of shared Windows FS retry primitives from `store/fsRetry.ts`
 * so existing `reading/` callers and scripts keep working without churn.
 */

export {
  FS_RETRY_BUDGET_MS,
  FS_RETRY_DELAY_MS,
  FS_RETRY_LARGE_MS,
  removeScratch,
  withFsRetry,
  withFsRetrySync,
  type FsRetryOptions,
} from "../store/fsRetry.js";
