/**
 * Conservative, fenced single-writer lock for the artwork asset store (`<home>/.lock`).
 *
 * Takeover is permitted ONLY when:
 *   (a) `owner.json` is readable, belongs to the exact same `(bootId, pidNs)`
 *       namespace (or both null on non-Linux), AND the owner PID is positively
 *       dead or recycled (`processStartTime` differs); OR
 *   (b) `owner.json` is missing and the lock directory is older than
 *       `ARTWORK_LOCK_OWNERLESS_GRACE_MS`.
 *
 * To eliminate the TOCTOU race where a delayed contender renames away a live
 * successor's `.lock`, takeover renames `.lock` to `.lock.reclaim-<pid>-<uuid>`
 * and immediately verifies that the moved directory still holds the exact
 * expected `owner.json` (or ownerless inode/age). On any mismatch, the live
 * successor's lock is restored back to `.lock` instead of deleted.
 */

import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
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

/** Grace period for crash debris left between `mkdir` and `owner.json` write. */
export const ARTWORK_LOCK_OWNERLESS_GRACE_MS = 10_000;
const DEFAULT_WAIT_MS = 3_000;
const POLL_MS = 50;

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
  | { kind: "dead-owner"; expectedOwnerRaw: string }
  | { kind: "ownerless"; expectedIdentity: { dev: bigint; ino: bigint } };

type OwnerReadResult =
  | { state: "ok"; owner: ArtworkLockOwner; raw: string }
  | { state: "missing" }
  | { state: "corrupt" };

const NO_INODE = new Set<bigint>([0n, 0xffff_ffff_ffff_ffffn]);

function readOwner(lockDir: string): OwnerReadResult {
  const ownerPath = join(lockDir, "owner.json");
  let raw: string;
  try {
    const info = lstatSync(ownerPath);
    if (info.isSymbolicLink() || !info.isFile()) return { state: "corrupt" };
    raw = readFileSync(ownerPath, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { state: "missing" }
      : { state: "corrupt" };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { state: "corrupt" };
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
      return { state: "corrupt" };
    }
    return {
      state: "ok",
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
    return { state: "corrupt" };
  }
}

function readRawOwnerText(dir: string): { state: "present"; raw: string } | { state: "missing" } | { state: "error" } {
  const ownerPath = join(dir, "owner.json");
  try {
    const info = lstatSync(ownerPath);
    if (info.isSymbolicLink() || !info.isFile()) return { state: "error" };
    return { state: "present", raw: readFileSync(ownerPath, "utf8") };
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { state: "missing" }
      : { state: "error" };
  }
}

function lockDirAgeMs(lockDir: string): number | null {
  try {
    return Date.now() - lstatSync(lockDir).mtimeMs;
  } catch {
    return null;
  }
}

function sameDirectory(path: string, identity: { dev: bigint; ino: bigint }): boolean {
  if (NO_INODE.has(identity.ino)) return false;
  try {
    const now = lstatSync(path, { bigint: true });
    return !now.isSymbolicLink() && now.dev === identity.dev && now.ino === identity.ino;
  } catch {
    return false;
  }
}

function restoreLiveLock(reclaimDir: string, lockDir: string): void {
  try {
    withFsRetrySync(() => renameSync(reclaimDir, lockDir));
  } catch {
    // Another contender already created `.lock`; leave `reclaimDir` intact rather
    // than deleting the live successor's evidence.
  }
}

/**
 * Inspect `<home>/.lock` and return a fenced reclaim plan when the lock is
 * provably stale, or `null` when it must not be taken over.
 */
export function inspectStaleArtworkLock(lockDir: string): StaleArtworkLockPlan | null {
  assertNotSymlinkSync(lockDir, ".lock");
  const age = lockDirAgeMs(lockDir);
  if (age === null) return null;
  const result = readOwner(lockDir);
  if (result.state === "ok") {
    return isProcessIdentityDead(result.owner)
      ? { kind: "dead-owner", expectedOwnerRaw: result.raw }
      : null;
  }
  if (result.state === "missing" && age > ARTWORK_LOCK_OWNERLESS_GRACE_MS) {
    try {
      const id = lstatSync(lockDir, { bigint: true });
      if (id.isSymbolicLink() || !id.isDirectory()) return null;
      return { kind: "ownerless", expectedIdentity: { dev: id.dev, ino: id.ino } };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Execute a fenced stale-lock takeover using a pre-captured {@link StaleArtworkLockPlan}.
 * If a live successor replaced `.lock` before our rename landed, restores the
 * successor's `.lock` and returns `false` without deleting it.
 */
export function reclaimStaleArtworkLock(
  lockDir: string,
  plan: StaleArtworkLockPlan,
): boolean {
  assertNotSymlinkSync(lockDir, ".lock");
  const reclaimDir = `${lockDir}.reclaim-${process.pid}-${randomUUID()}`;
  try {
    withFsRetrySync(() => renameSync(lockDir, reclaimDir));
  } catch {
    return false;
  }

  let matched = false;
  if (plan.kind === "dead-owner") {
    const moved = readRawOwnerText(reclaimDir);
    matched = moved.state === "present" && moved.raw === plan.expectedOwnerRaw;
  } else {
    const movedOwner = readRawOwnerText(reclaimDir);
    const movedAge = lockDirAgeMs(reclaimDir);
    const inodeOk =
      NO_INODE.has(plan.expectedIdentity.ino) ||
      sameDirectory(reclaimDir, plan.expectedIdentity);
    matched =
      movedOwner.state === "missing" &&
      inodeOk &&
      movedAge !== null &&
      movedAge > ARTWORK_LOCK_OWNERLESS_GRACE_MS;
  }

  if (!matched) {
    restoreLiveLock(reclaimDir, lockDir);
    return false;
  }

  try {
    withFsRetrySync(() => rmSync(reclaimDir, { recursive: true, force: true }));
  } catch {
    // Inert leftover reclaim directory; safe to ignore.
  }
  return true;
}

function buildBusyError(lockDir: string): ArtworkLockBusyError {
  const result = readOwner(lockDir);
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
    return new ArtworkLockBusyError(
      `上一个修改图片资产的进程（pid ${result.owner.pid}）已退出，但写锁接管未能完成，请稍后重试`,
    );
  }
  if (result.state === "missing") {
    const age = Math.max(0, lockDirAgeMs(lockDir) ?? 0);
    const waitSec = Math.max(1, Math.ceil((ARTWORK_LOCK_OWNERLESS_GRACE_MS - age) / 1000));
    return new ArtworkLockBusyError(
      `图片资产写锁尚未写入属主信息（已存在 ${Math.ceil(age / 1000)} 秒），约 ${waitSec} 秒后重试可自动清理残留锁`,
    );
  }
  return new ArtworkLockBusyError(
    "图片资产写锁目录中的 owner.json 不可读或已损坏，保守策略已拒绝自动接管，请确认无其他写入进程后手动检查 .lock 目录",
  );
}

function releaseLock(lockDir: string, token: string): void {
  try {
    const info = lstatSync(lockDir);
    if (info.isSymbolicLink()) return;
  } catch {
    return;
  }
  const current = readOwner(lockDir);
  if (current.state !== "ok" || current.owner.token !== token) return;
  withFsRetrySync(() => rmSync(lockDir, { recursive: true, force: true }));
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

  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      const plan = inspectStaleArtworkLock(lockDir);
      if (plan && reclaimStaleArtworkLock(lockDir, plan)) continue;
      if (Date.now() >= deadline) throw buildBusyError(lockDir);
      await Bun.sleep(POLL_MS);
    }
  }

  const token = randomUUID();
  const identity = statSync(lockDir, { bigint: true });
  const owner: ArtworkLockOwner = {
    ...currentProcessIdentity(),
    token,
    createdAt: Date.now(),
  };

  try {
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify(owner), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw buildBusyError(lockDir);
    }
    if (sameDirectory(lockDir, identity)) {
      withFsRetrySync(() => rmSync(lockDir, { recursive: true, force: true }));
    }
    throw err;
  }

  try {
    return await run();
  } finally {
    releaseLock(lockDir, token);
  }
}
