/**
 * The two operations that change a generation store: installing a candidate
 * and pruning old generations. Both run under the single-writer lock.
 *
 * An install fills a private staging area, verifies the candidate with the
 * installer, moves it into `generations/`, and only then moves the pointers.
 * A failed or interrupted install leaves the previous generation current and
 * no partial directory behind. No network I/O happens here: the caller's
 * `prepare` callback fills the staging area.
 */

import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  statfs,
} from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "../utils/log.js";
import { READING_FILES, type ReadingManifest } from "./contract.js";
import { FS_RETRY_LARGE_MS, withFsRetry } from "./fsRetry.js";
import {
  hasLiveLease,
  readGeneration,
  verifyGeneration,
  writeMeta,
  type GenerationInfo,
} from "./generation.js";
import {
  expandedDiskBytes,
  install,
  packageDiskBytes,
  readManifest,
} from "./install.js";
import { withLock } from "./lock.js";
import {
  ensureLayout,
  generationPath,
  listGenerations,
  readPointer,
  storePaths,
  writePointer,
  type StorePaths,
} from "./layout.js";

const log = createLogger("ef.reading");

/** A generation out of use for this long, and unread, may be dropped. */
const RETIRE_GRACE_MS = 24 * 60 * 60_000;
const MIB = 2 ** 20;

export interface StagingArea {
  /** Private work directory; removed when the install ends, however it ends. */
  root: string;
  /** Suggested directory for the three package files. */
  packageDir: string;
  /** Where the installer must find the extracted database. */
  databasePath: string;
  /** Verify free space on the store volume before writing large files. */
  requireSpace: (bytes: number) => Promise<void>;
}

/** Fill a staging area and return the directory holding the package to install. */
export type PreparePackage = (staging: StagingArea) => Promise<string>;

export interface InstallOutcome {
  info: GenerationInfo;
  /** False when that generation was already the one to start from. */
  changed: boolean;
}

export interface WriterOptions {
  /** Free bytes at a path; tests inject it to simulate a full disk. */
  freeBytes?: (path: string) => Promise<number>;
  /** How long to wait for another writer before giving up. */
  lockWaitMs?: number;
}

async function diskFreeBytes(path: string): Promise<number> {
  const fs = await statfs(path);
  return Number(fs.bsize) * Number(fs.bavail);
}

async function requireSpace(
  home: string,
  bytes: number,
  options: WriterOptions,
): Promise<void> {
  const free = await (options.freeBytes ?? diskFreeBytes)(home);
  if (free < bytes) {
    throw Error(
      `磁盘空间不足：安装需要约 ${Math.ceil(bytes / MIB)} MiB，当前可用 ${Math.floor(free / MIB)} MiB`,
    );
  }
}

/**
 * Install one candidate under the single-writer lock. `prepare` fills the
 * staging area (from a local directory or a download) and returns the
 * package directory; the store verifies, moves it into place and moves the
 * pointers. Nothing changes for readers unless everything succeeds.
 */
export async function installCandidate(
  home: string,
  prepare: PreparePackage,
  options: WriterOptions = {},
): Promise<InstallOutcome> {
  const paths = storePaths(home);
  await ensureLayout(paths);
  return withLock(
    home,
    async () => {
      // The lock proves no live install owns a staging directory.
      await withFsRetry(
        () => rm(paths.staging, { recursive: true, force: true }),
        { budgetMs: FS_RETRY_LARGE_MS },
      );
      await ensureLayout(paths);
      const root = join(paths.staging, randomUUID());
      const packageDir = join(root, "package");
      await mkdir(packageDir, { recursive: true });
      const staging: StagingArea = {
        root,
        packageDir,
        databasePath: join(root, READING_FILES.database),
        requireSpace: (bytes) => requireSpace(home, bytes, options),
      };
      try {
        const source = await prepare(staging);
        const manifest = await readManifest(source);
        // When the gzip archive was already downloaded into staging on this
        // volume, only the extracted database + headroom still needs space.
        const needed =
          source === staging.packageDir
            ? expandedDiskBytes(manifest)
            : packageDiskBytes(manifest);
        await requireSpace(home, needed, options);
        await install(source, staging.databasePath);
        return await promote(paths, staging, source, manifest);
      } finally {
        await withFsRetry(
          () => rm(root, { recursive: true, force: true }),
          { budgetMs: FS_RETRY_LARGE_MS },
        );
      }
    },
    { waitMs: options.lockWaitMs },
  );
}

/** Caller holds the lock. */
async function promote(
  paths: StorePaths,
  staging: StagingArea,
  source: string,
  manifest: ReadingManifest,
): Promise<InstallOutcome> {
  const dir = generationPath(paths, manifest.snapshot);
  let aside: string | null = null;
  let repairNeeded = false;
  const existing = await readGeneration(dir);
  if (existing) {
    // A readable identity is not a usable generation: when the stored body
    // of this very snapshot is damaged, the repeat install (a repeated
    // `story import`, or the anchored install of an all-unusable store) is
    // the repair, so the staged copy that just passed every check replaces
    // the directory instead of being discarded.
    try {
      await verifyGeneration(existing);
    } catch (err) {
      repairNeeded = true;
      const reason = err instanceof Error ? err.message : String(err);
      log(
        "WARN",
        `已安装的文本快照代际 ${existing.tag} 校验失败（${reason}），正在用本次校验通过的安装替换`,
      );
    }
  }
  let info = repairNeeded ? null : existing;
  if (!info) {
    // Assemble the complete generation directory inside staging first, then
    // rename atomically into `generations/<snapshot>` so lock-free readers
    // never observe a half-populated directory.
    const readyDir = join(staging.root, `ready-${randomUUID()}`);
    await mkdir(readyDir, { recursive: true });
    await withFsRetry(
      () => rename(staging.databasePath, join(readyDir, READING_FILES.database)),
      { budgetMs: FS_RETRY_LARGE_MS },
    );
    await copyFile(
      join(source, READING_FILES.manifest),
      join(readyDir, READING_FILES.manifest),
    );
    await copyFile(
      join(source, READING_FILES.coverage),
      join(readyDir, READING_FILES.coverage),
    );
    await writeMeta(readyDir, { installedAt: Date.now(), retiredAt: null });

    if (repairNeeded && existing) {
      // The aside lives in staging, outside `generations/`: a leftover that
      // the next install wipes cannot list as a generation there.
      aside = join(paths.staging, `replaced-${randomUUID()}`);
      try {
        await withFsRetry(() => rename(dir, aside!), {
          budgetMs: FS_RETRY_LARGE_MS,
        });
      } catch (renameErr) {
        throw Error(
          `损坏的文本快照代际 ${existing.tag} 无法被替换（${renameErr instanceof Error ? renameErr.message : String(renameErr)}）。可能有进程（如正在运行的服务）仍打开该文件，请停止服务后重新运行安装`,
        );
      }
    } else {
      // An interrupted install may have left a directory without its files.
      await withFsRetry(() => rm(dir, { recursive: true, force: true }));
    }
    try {
      await withFsRetry(() => rename(readyDir, dir), {
        budgetMs: FS_RETRY_LARGE_MS,
      });
    } catch (promoteErr) {
      if (aside !== null) {
        await withFsRetry(() => rename(aside!, dir), {
          budgetMs: FS_RETRY_LARGE_MS,
        }).catch(() => undefined);
      }
      throw promoteErr;
    }
    info = await readGeneration(dir);
    if (!info) throw Error("安装后的代际目录无法读取");
  }
  if (aside !== null) {
    await withFsRetry(() => rm(aside, { recursive: true, force: true }), { budgetMs: FS_RETRY_LARGE_MS }).catch(
      () => undefined,
    );
  }
  const before = await readPointer(paths, "current");
  if (before !== info.snapshot) {
    if (before) await writePointer(paths, "previous", before);
    await writePointer(paths, "current", info.snapshot);
  }
  await stampRetirement(paths);
  return { info, changed: before !== info.snapshot };
}

/** Caller holds the lock. Record when a generation stops being current or previous. */
async function stampRetirement(paths: StorePaths): Promise<void> {
  const used = new Set([
    await readPointer(paths, "current"),
    await readPointer(paths, "previous"),
  ]);
  for (const info of await listGenerations(paths)) {
    // Write only when the recorded state disagrees with the pointers.
    if (used.has(info.snapshot) !== (info.retiredAt === null)) {
      await writeMeta(info.dir, {
        installedAt: info.installedAt,
        retiredAt: used.has(info.snapshot) ? null : Date.now(),
      });
    }
  }
}

/**
 * Drop generations that are neither current, previous, in `keep` (a pinned
 * one) nor read by a live process, once they have been out of use for a day.
 * Files held open on another platform are left for a later run.
 */
export async function pruneGenerations(
  home: string,
  keep: readonly string[] = [],
  options: WriterOptions = {},
): Promise<string[]> {
  const paths = storePaths(home);
  await ensureLayout(paths);
  return withLock(
    home,
    async () => {
      await stampRetirement(paths);
      const protectedIds = new Set([
        await readPointer(paths, "current"),
        await readPointer(paths, "previous"),
        ...keep,
      ]);
      const removed: string[] = [];
      for (const name of await readdir(paths.generations)) {
        const dir = generationPath(paths, name);
        const info = await readGeneration(dir);
        if (!info) {
          await withFsRetry(() => rm(dir, { recursive: true, force: true }));
          continue;
        }
        const outOfUse =
          info.retiredAt !== null &&
          Date.now() - info.retiredAt > RETIRE_GRACE_MS;
        if (
          protectedIds.has(info.snapshot) ||
          !outOfUse ||
          (await hasLiveLease(dir))
        )
          continue;
        await withFsRetry(
          () => rm(dir, { recursive: true, force: true }),
          { budgetMs: FS_RETRY_LARGE_MS },
        ).catch(() => undefined);
        if (!(await stat(dir).catch(() => null))) removed.push(info.snapshot);
      }
      return removed;
    },
    { waitMs: options.lockWaitMs },
  );
}
