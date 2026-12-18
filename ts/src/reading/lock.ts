/**
 * Single-writer lock for a generation store.
 *
 * The lock is a directory created with an atomic `mkdir`, holding an `owner`
 * file written within milliseconds of taking it: the writer's pid and a
 * random token. A lock whose owner process is gone is stale; so is one older
 * than any bounded install can take, and one that never received an owner at
 * all once a short grace has passed (what a kill between `mkdir` and the
 * owner write leaves behind). Taking over is itself atomic (a rename) and
 * re-checked, so two processes that notice the same stale lock cannot both
 * end up holding the store; a release removes the lock only while it still
 * holds the writer's own token, so a writer that was taken over cannot
 * remove its successor's lock.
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

/** No bounded install may run longer than this; an older lock is stale. */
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

function isStale(lock: string): boolean {
  let age: number;
  try {
    age = Date.now() - statSync(lock).mtimeMs;
  } catch {
    return false; // removed meanwhile: simply retry
  }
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
  // Reaching here means no readable owner and the lock is younger than the
  // grace: either a writer in its first milliseconds or debris of a killed
  // one. Say what is known and when the takeover happens.
  let age = 0;
  try {
    age = Math.max(0, Date.now() - statSync(lock).mtimeMs);
  } catch {
    // gone between the stale check and here: report the young case anyway
  }
  const wait = Math.max(1, Math.ceil((LOCK_OWNERLESS_GRACE_MS - age) / 1000));
  return new LockBusyError(
    `文本快照的安装锁还没有属主信息（至今 ${Math.ceil(age / 1000)} 秒），` +
      `可能是一次刚被中断的安装留下的；约 ${wait} 秒后重试即可接管`,
  );
}

/**
 * Run `run` while holding the store lock. Throws {@link LockBusyError} when
 * another live writer holds it for longer than `waitMs`. The lock is always
 * released afterwards, including when `run` fails.
 */
export async function withLock<T>(
  home: string,
  run: () => Promise<T>,
  options: { waitMs?: number } = {},
): Promise<T> {
  const lock = join(home, "lock");
  const limit = Date.now() + (options.waitMs ?? DEFAULT_WAIT_MS);
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (isStale(lock)) {
        takeover(lock);
        continue;
      }
      if (Date.now() >= limit) {
        throw busyError(lock);
      }
      await Bun.sleep(POLL_MS);
    }
  }
  const token = randomUUID();
  try {
    writeFileSync(
      join(lock, "owner"),
      JSON.stringify({ pid: process.pid, at: Date.now(), token }),
    );
  } catch (err) {
    // The owner file is what keeps the lock from reading as debris; without
    // it the lock would block the next writer for the grace period.
    rmSync(lock, { recursive: true, force: true });
    throw err;
  }
  try {
    return await run();
  } finally {
    release(lock, token);
  }
}

/** Remove the lock only while it still answers to our token. */
function release(lock: string, token: string): void {
  if (readOwner(lock)?.token !== token) return; // taken over meanwhile
  withFsRetrySync(() => rmSync(lock, { recursive: true, force: true }));
}

function takeover(lock: string): void {
  // Re-checked right before the rename: whoever refreshed or removed the
  // lock meanwhile keeps it, and only one taker can win the rename.
  if (!isStale(lock)) return;
  const aside = `${lock}.stale-${randomUUID()}`;
  try {
    withFsRetrySync(() => renameSync(lock, aside));
  } catch {
    return; // another process took it over first
  }
  withFsRetrySync(() => rmSync(aside, { recursive: true, force: true }));
}
