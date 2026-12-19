/**
 * Single-writer lock for a generation store.
 *
 * The lock is a directory created with an atomic `mkdir`, holding an `owner`
 * file written within milliseconds of taking it: the writer's pid and a
 * random token. While it runs, the holder refreshes the lock by rewriting a
 * `beat` file every few minutes, so a slow but live install never loses it.
 * A lock is stale when nothing has refreshed it for far longer than any
 * install a command may legitimately take (a dead, hung or rebooted-away
 * writer), when its owner process is gone, or when it never received an
 * owner at all once a short grace has passed (what a kill between `mkdir`
 * and the owner write leaves behind). Taking over is itself atomic (a
 * rename) and re-checked, so two processes that notice the same stale lock
 * cannot both end up holding the store; a release removes the lock only
 * while it still holds the writer's own token, so a writer that was taken
 * over cannot remove its successor's lock.
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { processAlive } from "../utils/process.js";
import { withFsRetrySync } from "./fsRetry.js";

/** How often a live holder refreshes the lock while its install runs. */
export const LOCK_HEARTBEAT_MS = 5 * 60_000;
/**
 * A lock is stale when nothing has refreshed it for this long: the holder
 * beats every {@link LOCK_HEARTBEAT_MS}, so half an hour of silence means a
 * dead, hung or rebooted-away writer. `story install --timeout` accepts
 * longer than this; the heartbeat, not this limit, is what keeps a
 * legitimate slow install in possession of its lock.
 */
export const LOCK_STALE_AFTER_MS = 30 * 60_000;
/**
 * A lock without a readable owner gets this long to receive one. A live
 * writer writes `owner` within milliseconds of the `mkdir`; past the grace,
 * an ownerless lock is debris and is taken over.
 */
export const LOCK_OWNERLESS_GRACE_MS = 10_000;
const POLL_MS = 200;
const DEFAULT_WAIT_MS = 3_000;

export class LockBusyError extends Error {}

interface Owner {
  pid: number;
  at: number;
  token?: string;
}

function readOwner(lock: string): Owner | null {
  try {
    const owner = JSON.parse(
      readFileSync(join(lock, "owner"), "utf8"),
    ) as Partial<Owner>;
    return typeof owner.pid === "number" ? (owner as Owner) : null;
  } catch {
    return null;
  }
}

/** Milliseconds since the lock was last refreshed, or null when it is gone. */
function lockAge(lock: string): number | null {
  try {
    let latest = statSync(lock).mtimeMs;
    try {
      latest = Math.max(latest, statSync(join(lock, "beat")).mtimeMs);
    } catch {
      // No beat yet: the directory's own mtime decides.
    }
    return Date.now() - latest;
  } catch {
    return null; // removed meanwhile: simply retry
  }
}

function isStale(lock: string): boolean {
  const age = lockAge(lock);
  if (age === null) return false;
  if (age > LOCK_STALE_AFTER_MS) return true;
  const owner = readOwner(lock);
  if (owner) return !processAlive(owner.pid);
  // No readable owner: either a writer that has not written it yet, or the
  // debris of a killed one. Only the age decides.
  return age > LOCK_OWNERLESS_GRACE_MS;
}

/** Why the lock could not be taken, without asserting more than is known. */
function busyError(lock: string): LockBusyError {
  const owner = readOwner(lock);
  if (owner && processAlive(owner.pid)) {
    return new LockBusyError(
      `另一个进程（pid ${owner.pid}）正在安装或更新文本快照，请稍后重试`,
    );
  }
  if (owner) {
    // The owner record is readable but its writer has ended, and the
    // takeover could not rename the lock away (a foreign rename error,
    // say). Say what is known and what to check.
    return new LockBusyError(
      `上一个安装文本快照的进程（pid ${owner.pid}）已经结束，但它的安装锁未能被接管。` +
        `请确认没有其他 endfield-mcp 进程仍在运行，稍后重试；若反复出现，可手动删除锁目录后重试`,
    );
  }
  // Reaching here means no readable owner and the lock is younger than the
  // grace: either a writer in its first milliseconds or debris of a killed
  // one. Say what is known and when the takeover happens.
  const age = Math.max(0, lockAge(lock) ?? 0);
  const wait = Math.max(1, Math.ceil((LOCK_OWNERLESS_GRACE_MS - age) / 1000));
  return new LockBusyError(
    `文本快照的安装锁还没有属主信息（至今 ${Math.ceil(age / 1000)} 秒），` +
      `可能是一次刚被中断的安装留下的；约 ${wait} 秒后重试即可接管`,
  );
}

/**
 * Inode numbers a file system reports when it has none to give. There the
 * directory at the lock path cannot be told apart from a successor's, so
 * nothing may be removed on that evidence.
 */
const NO_INODE = new Set<bigint>([0n, 0xffff_ffff_ffff_ffffn]);

/** Whether `path` is still the directory recorded after the `mkdir`. */
const sameDirectory = (
  path: string,
  identity: { dev: bigint; ino: bigint },
): boolean => {
  if (NO_INODE.has(identity.ino)) return false; // cannot be proven
  try {
    const now = statSync(path, { bigint: true });
    return now.dev === identity.dev && now.ino === identity.ino;
  } catch {
    return false; // gone: there is nothing left to remove
  }
};

/**
 * Refresh the lock while its holder runs, so a slow but live install never
 * reads as stale. Stops as soon as the lock no longer carries this writer's
 * token: it was taken over, and refreshing the successor's directory would
 * only keep its lock alive.
 */
function startHeartbeat(
  lock: string,
  token: string,
  beatMs: number,
): ReturnType<typeof setInterval> | null {
  if (beatMs <= 0) return null;
  const beat: ReturnType<typeof setInterval> = setInterval(() => {
    if (readOwner(lock)?.token !== token) {
      clearInterval(beat);
      return;
    }
    try {
      writeFileSync(join(lock, "beat"), String(Date.now()));
    } catch {
      // The staleness rules age the lock out when the refresh keeps
      // failing; a failed beat must never crash the writer.
    }
  }, beatMs);
  beat.unref?.();
  return beat;
}

/**
 * Run `run` while holding the store lock. Throws {@link LockBusyError} when
 * another live writer holds it for longer than `waitMs`. The lock is always
 * released afterwards, including when `run` fails.
 */
export async function withLock<T>(
  home: string,
  run: () => Promise<T>,
  options: { waitMs?: number; beatMs?: number } = {},
): Promise<T> {
  const lock = join(home, "lock");
  const limit = Date.now() + (options.waitMs ?? DEFAULT_WAIT_MS);
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // A stale lock is taken over however short the wait: waiting is for
      // live writers. A takeover that cannot win the rename (a foreign
      // rename error, say) backs off instead of spinning, and the limit
      // ends the wait with the honest busy error.
      if (isStale(lock) && takeover(lock)) continue;
      if (Date.now() >= limit) throw busyError(lock);
      await Bun.sleep(POLL_MS);
    }
  }
  const token = randomUUID();
  // The directory's identity is what cleanup may rely on: it may only
  // remove what this writer created, never what a successor put in its
  // place.
  const identity = statSync(lock, { bigint: true });
  try {
    // Exclusive: a writer that stalled past the grace, whose lock was taken
    // over meanwhile, must not overwrite its successor's owner record.
    writeFileSync(
      join(lock, "owner"),
      JSON.stringify({ pid: process.pid, at: Date.now(), token }),
      { flag: "wx" },
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      // Another writer's record already sits under this path: this writer
      // stalled and was taken over, or a deposed predecessor wrote into the
      // directory that replaced its own. Either way one writer holds the
      // store and this one does not, so the lock is not ours to remove.
      throw busyError(lock);
    }
    // The owner file is what keeps the lock from reading as debris; without
    // it the lock would block the next writer for the grace period. Where
    // the directory cannot be told apart from a successor's, that delay is
    // the smaller harm.
    if (sameDirectory(lock, identity)) {
      rmSync(lock, { recursive: true, force: true });
    }
    throw err;
  }
  const beat = startHeartbeat(lock, token, options.beatMs ?? LOCK_HEARTBEAT_MS);
  try {
    return await run();
  } finally {
    if (beat) clearInterval(beat);
    release(lock, token);
  }
}

/** Remove the lock only while it still answers to our token. */
function release(lock: string, token: string): void {
  if (readOwner(lock)?.token !== token) return; // taken over meanwhile
  withFsRetrySync(() => rmSync(lock, { recursive: true, force: true }));
}

/**
 * Rename a stale lock out of the way. False when this caller did not win:
 * the lock was refreshed or removed meanwhile, or another taker got it.
 */
function takeover(lock: string): boolean {
  // Re-checked right before the rename: whoever refreshed or removed the
  // lock meanwhile keeps it, and only one taker can win the rename.
  if (!isStale(lock)) return false;
  const aside = `${lock}.stale-${randomUUID()}`;
  try {
    withFsRetrySync(() => renameSync(lock, aside));
  } catch {
    return false;
  }
  try {
    withFsRetrySync(() => rmSync(aside, { recursive: true, force: true }));
  } catch {
    // Best effort: a leftover directory beside the lock is inert.
  }
  return true;
}
