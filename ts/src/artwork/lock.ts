/**
 * Conservative single-writer lock for the artwork asset store (`<home>/.lock`).
 *
 * Unlike time-window locks, this lock NEVER steals ownership solely because time
 * has elapsed. Takeover is permitted ONLY when:
 *   (a) `owner.json` is readable, belongs to the exact same `(bootId, pidNs)`
 *       namespace (or both null on non-Linux), AND the owner PID is positively
 *       dead or recycled (`processStartTime` differs); OR
 *   (b) `owner.json` is missing and the lock directory is older than
 *       `ARTWORK_LOCK_OWNERLESS_GRACE_MS` (crash debris between `mkdir` and
 *       writing `owner.json`).
 */

import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { withFsRetrySync } from "../reading/fsRetry.js";
import {
  processAlive,
  processNamespaceContext,
  processStartTime,
} from "../utils/process.js";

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

type OwnerReadResult =
  | { state: "ok"; owner: ArtworkLockOwner }
  | { state: "missing" }
  | { state: "corrupt" };

const NO_INODE = new Set<bigint>([0n, 0xffff_ffff_ffff_ffffn]);

function readOwner(lockDir: string): OwnerReadResult {
  let raw: string;
  try {
    raw = readFileSync(join(lockDir, "owner.json"), "utf8");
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

function lockDirAgeMs(lockDir: string): number | null {
  try {
    return Date.now() - statSync(lockDir).mtimeMs;
  } catch {
    return null;
  }
}

function isSameNamespace(owner: Pick<ArtworkLockOwner, "bootId" | "pidNs">): boolean {
  const current = processNamespaceContext();
  const curBoot = current?.bootId ?? null;
  const curNs = current?.pidNs ?? null;
  return owner.bootId === curBoot && owner.pidNs === curNs;
}

function isOwnerPositivelyDead(owner: ArtworkLockOwner): boolean {
  if (!isSameNamespace(owner)) return false;
  if (!processAlive(owner.pid)) return true;
  if (owner.startTime !== null) {
    const currentStart = processStartTime(owner.pid);
    if (currentStart !== null && currentStart !== owner.startTime) {
      return true;
    }
  }
  return false;
}

function canTakeOver(lockDir: string): boolean {
  const age = lockDirAgeMs(lockDir);
  if (age === null) return false;
  const result = readOwner(lockDir);
  if (result.state === "ok") {
    return isOwnerPositivelyDead(result.owner);
  }
  if (result.state === "missing") {
    return age > ARTWORK_LOCK_OWNERLESS_GRACE_MS;
  }
  return false;
}

function takeover(lockDir: string): boolean {
  if (!canTakeOver(lockDir)) return false;
  const aside = `${lockDir}.stale-${randomUUID()}`;
  try {
    withFsRetrySync(() => renameSync(lockDir, aside));
  } catch {
    return false;
  }
  try {
    withFsRetrySync(() => rmSync(aside, { recursive: true, force: true }));
  } catch {
    // Inert leftover aside directory; safe to ignore.
  }
  return true;
}

function sameDirectory(path: string, identity: { dev: bigint; ino: bigint }): boolean {
  if (NO_INODE.has(identity.ino)) return false;
  try {
    const now = statSync(path, { bigint: true });
    return now.dev === identity.dev && now.ino === identity.ino;
  } catch {
    return false;
  }
}

function buildBusyError(lockDir: string): ArtworkLockBusyError {
  const result = readOwner(lockDir);
  if (result.state === "ok") {
    if (!isSameNamespace(result.owner)) {
      return new ArtworkLockBusyError(
        `图片资产存储目录正被其他命名空间或宿主机的进程（pid ${result.owner.pid}）持有写锁，保守策略已拒绝接管，请稍后重试`,
      );
    }
    if (!isOwnerPositivelyDead(result.owner)) {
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
  const deadline = Date.now() + (options.waitMs ?? DEFAULT_WAIT_MS);

  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      if (canTakeOver(lockDir) && takeover(lockDir)) continue;
      if (Date.now() >= deadline) throw buildBusyError(lockDir);
      await Bun.sleep(POLL_MS);
    }
  }

  const token = randomUUID();
  const identity = statSync(lockDir, { bigint: true });
  const ns = processNamespaceContext();
  const owner: ArtworkLockOwner = {
    pid: process.pid,
    startTime: processStartTime(process.pid),
    bootId: ns?.bootId ?? null,
    pidNs: ns?.pidNs ?? null,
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
