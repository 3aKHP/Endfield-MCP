/**
 * Windows-only retries for the rename and removal operations of a local store.
 *
 * On Windows a path cannot be renamed or removed while any handle to it is
 * open: one whose close is still pending, or a virus scanner examining a file
 * that was just written and closed. Such locks clear within moments, so on
 * Windows only, an operation that fails with EBUSY, EPERM or ENOTEMPTY is
 * retried with a short backoff for at most FS_RETRY_BUDGET_MS; when the
 * retries run out the original error is thrown untouched. On other platforms
 * the operation runs once and every error is thrown at once, so a genuine
 * permission problem is never masked.
 */

import { mkdir, open, rename, rm, statfs, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** Total time a Windows retry may spend before the original error surfaces. */
export const FS_RETRY_BUDGET_MS = 10_000;
/**
 * The same budget for paths that hold a whole library: a virus scanner needs
 * seconds to release a file of hundreds of megabytes, and an install must
 * not fail while the scan is still running.
 */
export const FS_RETRY_LARGE_MS = 60_000;
/** First backoff step; each further attempt waits twice as long. */
export const FS_RETRY_DELAY_MS = 50;

const LOCKED_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

/**
 * Remove the scratch path a script created. On Windows a path that stays
 * locked is left behind rather than failing a run that succeeded; on other
 * platforms the error propagates.
 */
export async function removeScratch(path: string): Promise<void> {
  await withFsRetry(() => rm(path, { recursive: true, force: true })).catch(
    (err: unknown) => {
      if (process.platform !== "win32") throw err;
    },
  );
}

export interface FsRetryOptions {
  /** Overrides the Windows-only switch; tests inject it. */
  onWindows?: boolean;
  /** Overrides {@link FS_RETRY_BUDGET_MS}; tests shorten it. */
  budgetMs?: number;
  /** Overrides {@link FS_RETRY_DELAY_MS}; tests shorten it. */
  delayMs?: number;
}

function isLocked(err: unknown): boolean {
  return LOCKED_CODES.has((err as NodeJS.ErrnoException).code ?? "");
}

/**
 * Run `op`, retrying Windows file locks until it succeeds or the budget runs
 * out. Resolves or throws exactly what `op` did — the error is never replaced.
 */
export async function withFsRetry<T>(
  op: () => Promise<T>,
  options: FsRetryOptions = {},
): Promise<T> {
  const onWindows = options.onWindows ?? process.platform === "win32";
  if (!onWindows) return op();
  const budget = options.budgetMs ?? FS_RETRY_BUDGET_MS;
  const delay = options.delayMs ?? FS_RETRY_DELAY_MS;
  const deadline = Date.now() + budget;
  let wait = delay;
  for (;;) {
    try {
      return await op();
    } catch (err) {
      if (!isLocked(err) || Date.now() >= deadline) throw err;
      await Bun.sleep(Math.min(wait, deadline - Date.now()));
      wait *= 2;
    }
  }
}

/** Synchronous form of {@link withFsRetry} for store locks and exit hooks. */
export function withFsRetrySync<T>(
  op: () => T,
  options: FsRetryOptions = {},
): T {
  const onWindows = options.onWindows ?? process.platform === "win32";
  if (!onWindows) return op();
  const budget = options.budgetMs ?? FS_RETRY_BUDGET_MS;
  const delay = options.delayMs ?? FS_RETRY_DELAY_MS;
  const deadline = Date.now() + budget;
  let wait = delay;
  for (;;) {
    try {
      return op();
    } catch (err) {
      if (!isLocked(err) || Date.now() >= deadline) throw err;
      Bun.sleepSync(Math.min(wait, deadline - Date.now()));
      wait *= 2;
    }
  }
}

/**
 * Atomically write `data` to `tmpPath`, optionally `fsync`, and rename onto
 * `targetPath` using {@link withFsRetry}. Cleans up `tmpPath` on failure.
 */
export async function atomicWriteFile(
  tmpPath: string,
  targetPath: string,
  data: string | Uint8Array,
  syncToDisk = false,
): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    if (syncToDisk) {
      fh = await open(tmpPath, "wx");
      await fh.writeFile(data, typeof data === "string" ? "utf8" : undefined);
      await fh.sync();
      await fh.close();
      fh = null;
    } else {
      await writeFile(tmpPath, data);
    }
    await withFsRetry(() => rename(tmpPath, targetPath));
  } catch (err) {
    if (fh) await fh.close().catch(() => undefined);
    await withFsRetry(() => rm(tmpPath, { force: true })).catch(() => undefined);
    throw err;
  }
}

/** Query free bytes available to non-root callers on `target`'s filesystem (walking up on ENOENT). */
export async function diskFreeBytes(target: string): Promise<number> {
  let probe = resolve(target);
  for (;;) {
    try {
      const fs = await statfs(probe);
      return Number(fs.bsize) * Number(fs.bavail);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      const parent = dirname(probe);
      if (parent === probe) throw err;
      probe = parent;
    }
  }
}
