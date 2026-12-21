/**
 * Conservative, race-free single-writer lock for the artwork asset store
 * (`<home>/.lock`), using the Non-Empty Atomic Directory Lock protocol:
 *
 *   1. Acquire: create `.lock.cand-<token>`, write & fsync `owner-<token>.json`
 *      inside it, then atomically `renameSync(candDir, .lock)`.
 *      - Zero ownerless window: `.lock` is non-empty from the instant it appears.
 *      - Contention is atomic on both POSIX and Windows: renaming onto an
 *        existing non-empty `.lock` fails (`ENOTEMPTY`/`EEXIST`/`EPERM`/`EACCES`)
 *        without ever overwriting a live owner.
 *   2. Stale reclaim: inspect `readdirSync(.lock)`.
 *      - If every owner file (`owner-<deadToken>.json` or legacy `owner.json`)
 *        belongs to the exact same `(bootId, pidNs)` namespace AND is positively
 *        dead or recycled, unlink that exact dead filename (`unlinkSync`), then
 *        call `rmdirSync(.lock)`.
 *      - If `.lock` is empty and older than `ARTWORK_LOCK_OWNERLESS_GRACE_MS`,
 *        call `rmdirSync(.lock)`.
 *      - Targeted `unlinkSync` + `rmdirSync` can NEVER touch a live successor's
 *        `owner-<liveToken>.json` or remove a non-empty live `.lock` — even
 *        under arbitrary 3-contender scheduling interleavings.
 *   3. Release: `unlinkSync(.lock/owner-<token>.json)` then `rmdirSync(.lock)`.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { withFsRetrySync } from "../store/fsRetry.js";
import {
  currentProcessIdentity,
  isProcessIdentityDead,
  isSameProcessNamespace,
} from "../store/process.js";
import { assertNotSymlinkSync } from "../store/storeKind.js";

/** Grace period for crash debris left as an empty `.lock` directory. */
export const ARTWORK_LOCK_OWNERLESS_GRACE_MS = 10_000;
const DEFAULT_WAIT_MS = 3_000;
const POLL_MS = 50;
const OWNER_FILE_RE = /^owner-[A-Za-z0-9_-]+\.json$/;
const LEGACY_OWNER_FILE = "owner.json";
const RENAME_CONTENTION_CODES = new Set(["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"]);

/** Raised when another writer holds `<home>/.lock` beyond the wait budget. */
export class ArtworkLockBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtworkLockBusyError";
  }
}

export interface ArtworkLockOwner {
  pid: number;
  startTime: string | null;
  bootId: string | null;
  pidNs: string | null;
  token: string;
  createdAt: number;
}

export type StaleArtworkLockPlan =
  | { kind: "dead-owner"; ownerFile: string; expectedOwnerRaw: string }
  | { kind: "ownerless" };

type OwnerFileResult =
  | { state: "ok"; file: string; owner: ArtworkLockOwner; raw: string }
  | { state: "missing" }
  | { state: "corrupt"; file: string };

/** Build the unique per-holder owner filename inside `<home>/.lock`. */
export function ownerFileName(token: string): string {
  return `owner-${token}.json`;
}

function isOwnerFileName(name: string): boolean {
  return OWNER_FILE_RE.test(name) || name === LEGACY_OWNER_FILE;
}

function parseOwnerFile(lockDir: string, file: string): OwnerFileResult {
  const ownerPath = join(lockDir, file);
  let raw: string;
  try {
    const info = lstatSync(ownerPath);
    if (info.isSymbolicLink() || !info.isFile()) return { state: "corrupt", file };
    raw = readFileSync(ownerPath, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { state: "missing" }
      : { state: "corrupt", file };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { state: "corrupt", file };
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.pid !== "number" ||
      !Number.isInteger(obj.pid) ||
      obj.pid <= 0 ||
      typeof obj.token !== "string" ||
      obj.token.length === 0 ||
      typeof obj.createdAt !== "number" ||
      !Number.isFinite(obj.createdAt) ||
      !(obj.startTime === null || typeof obj.startTime === "string") ||
      !(obj.bootId === null || typeof obj.bootId === "string") ||
      !(obj.pidNs === null || typeof obj.pidNs === "string")
    ) {
      return { state: "corrupt", file };
    }
    return {
      state: "ok",
      file,
      raw,
      owner: {
        pid: obj.pid,
        startTime: obj.startTime,
        bootId: obj.bootId,
        pidNs: obj.pidNs,
        token: obj.token,
        createdAt: obj.createdAt,
      },
    };
  } catch {
    return { state: "corrupt", file };
  }
}

function lockDirAgeMs(lockDir: string): number | null {
  try {
    return Date.now() - lstatSync(lockDir).mtimeMs;
  } catch {
    return null;
  }
}

function writeOwnerFileSync(ownerPath: string, owner: ArtworkLockOwner): void {
  const fd = openSync(ownerPath, "wx");
  try {
    writeFileSync(fd, JSON.stringify(owner), "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function tryRmdirEmptyLock(lockDir: string): boolean {
  try {
    rmdirSync(lockDir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Inspect `<home>/.lock` and return a targeted reclaim plan when the lock is
 * provably stale, or `null` when it must not be taken over.
 */
export function inspectStaleArtworkLock(lockDir: string): StaleArtworkLockPlan | null {
  assertNotSymlinkSync(lockDir, ".lock");
  let entries: string[];
  try {
    const info = lstatSync(lockDir);
    if (!info.isDirectory()) return null;
    entries = readdirSync(lockDir);
  } catch {
    return null;
  }

  if (entries.length === 0) {
    const age = lockDirAgeMs(lockDir);
    return age !== null && age > ARTWORK_LOCK_OWNERLESS_GRACE_MS
      ? { kind: "ownerless" }
      : null;
  }

  const ownerFiles = entries.filter(isOwnerFileName);
  // Conservative: never reclaim if unexpected non-owner files exist inside `.lock`.
  if (ownerFiles.length !== entries.length) return null;

  let deadCandidate: { file: string; raw: string } | null = null;
  for (const file of ownerFiles) {
    const parsed = parseOwnerFile(lockDir, file);
    if (parsed.state === "missing") return null;
    if (parsed.state === "corrupt") return null;
    if (!isProcessIdentityDead(parsed.owner)) return null;
    if (!deadCandidate) deadCandidate = { file: parsed.file, raw: parsed.raw };
  }

  return deadCandidate
    ? {
        kind: "dead-owner",
        ownerFile: deadCandidate.file,
        expectedOwnerRaw: deadCandidate.raw,
      }
    : null;
}

/**
 * Execute a targeted stale-lock reclaim using a pre-captured
 * {@link StaleArtworkLockPlan}.
 *
 * Unlinks ONLY the exact dead `owner-<deadToken>.json` (or verified legacy
 * `owner.json`) and attempts `rmdirSync(.lock)`. If a live successor already
 * owns `.lock`, `unlinkSync` returns `ENOENT` and `rmdirSync` fails with
 * `ENOTEMPTY` — never disturbing the live successor.
 */
export function reclaimStaleArtworkLock(
  lockDir: string,
  plan: StaleArtworkLockPlan,
): boolean {
  assertNotSymlinkSync(lockDir, ".lock");

  if (plan.kind === "ownerless") {
    return tryRmdirEmptyLock(lockDir);
  }

  const targetPath = join(lockDir, plan.ownerFile);
  if (plan.ownerFile === LEGACY_OWNER_FILE) {
    const current = parseOwnerFile(lockDir, LEGACY_OWNER_FILE);
    if (current.state !== "ok" || current.raw !== plan.expectedOwnerRaw) {
      return false;
    }
  }

  let unlinked = false;
  try {
    unlinkSync(targetPath);
    unlinked = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return false;
    }
  }

  const removedDir = tryRmdirEmptyLock(lockDir);
  if (removedDir) return true;
  // If we unlinked the dead owner file and `.lock` was already gone, reclaim succeeded;
  // if `.lock` is non-empty (live successor holds it), return false.
  return unlinked && !existsSync(lockDir);
}

function buildBusyError(lockDir: string): ArtworkLockBusyError {
  let entries: string[];
  try {
    entries = readdirSync(lockDir);
  } catch {
    return new ArtworkLockBusyError("图片资产写锁状态无法读取，请稍后重试");
  }
  if (entries.length === 0) {
    const age = Math.max(0, lockDirAgeMs(lockDir) ?? 0);
    const waitSec = Math.max(
      1,
      Math.ceil((ARTWORK_LOCK_OWNERLESS_GRACE_MS - age) / 1000),
    );
    return new ArtworkLockBusyError(
      `图片资产写锁尚未写入属主信息（已存在 ${Math.ceil(age / 1000)} 秒），约 ${waitSec} 秒后重试可自动清理残留锁`,
    );
  }

  let deadOwner: ArtworkLockOwner | null = null;
  for (const file of entries.filter(isOwnerFileName)) {
    const result = parseOwnerFile(lockDir, file);
    if (result.state === "ok") {
      if (!isSameProcessNamespace(result.owner)) {
        return new ArtworkLockBusyError(
          `图片资产存储目录正被其他命名空间或宿主机的进程（pid ${result.owner.pid}）持有写锁，保守策略已拒绝接管，请稍后重试`,
        );
      }
      if (!isProcessIdentityDead(result.owner)) {
        return new ArtworkLockBusyError(
          `另一个进程（pid ${result.owner.pid}）正在修改图片资产目录，请稍后重试`,
        );
      }
      deadOwner = result.owner;
    }
  }
  if (deadOwner) {
    return new ArtworkLockBusyError(
      `上一个修改图片资产的进程（pid ${deadOwner.pid}）已退出，但写锁接管未能完成，请稍后重试`,
    );
  }
  return new ArtworkLockBusyError(
    "图片资产写锁目录中的属主文件不可读或已损坏，保守策略已拒绝自动接管，请确认无其他写入进程后手动检查 .lock 目录",
  );
}

function releaseLock(lockDir: string, token: string): void {
  try {
    const info = lstatSync(lockDir);
    if (info.isSymbolicLink()) return;
  } catch {
    return;
  }
  const ownerPath = join(lockDir, ownerFileName(token));
  try {
    withFsRetrySync(() => unlinkSync(ownerPath));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  try {
    withFsRetrySync(() => {
      try {
        rmdirSync(lockDir);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") return;
        throw err;
      }
    });
  } catch {
    // Non-empty or transiently busy empty dir; next contender will clean up if empty.
  }
}

/**
 * Run `run` while holding `<home>/.lock`. Throws {@link ArtworkLockBusyError}
 * if another active writer retains the lock beyond `options.waitMs` (default 3000ms).
 */
export async function withArtworkLock<T>(
  home: string,
  run: () => Promise<T>,
  options: { waitMs?: number } = {},
): Promise<T> {
  mkdirSync(home, { recursive: true });
  const lockDir = join(home, ".lock");
  assertNotSymlinkSync(lockDir, ".lock");
  const deadline = Date.now() + (options.waitMs ?? DEFAULT_WAIT_MS);

  const token = randomUUID();
  const candDir = join(home, `.lock.cand-${token}`);
  const owner: ArtworkLockOwner = {
    ...currentProcessIdentity(),
    token,
    createdAt: Date.now(),
  };

  let acquired = false;
  try {
    mkdirSync(candDir);
    writeOwnerFileSync(join(candDir, ownerFileName(token)), owner);

    for (;;) {
      assertNotSymlinkSync(lockDir, ".lock");
      try {
        renameSync(candDir, lockDir);
        const installedOwner = join(lockDir, ownerFileName(token));
        if (!existsSync(installedOwner)) {
          throw new Error("写锁目录安装后未能验证当前进程的属主文件");
        }
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code ?? "";
        const isContention =
          RENAME_CONTENTION_CODES.has(code) &&
          (code === "EEXIST" || code === "ENOTEMPTY" || existsSync(lockDir));
        if (!isContention) throw err;

        const plan = inspectStaleArtworkLock(lockDir);
        if (plan && reclaimStaleArtworkLock(lockDir, plan)) continue;
        if (Date.now() >= deadline) throw buildBusyError(lockDir);
        await Bun.sleep(POLL_MS);
      }
    }
  } finally {
    if (!acquired) {
      try {
        withFsRetrySync(() => rmSync(candDir, { recursive: true, force: true }));
      } catch {
        // Best-effort candidate cleanup.
      }
    }
  }

  try {
    return await run();
  } finally {
    releaseLock(lockDir, token);
  }
}
