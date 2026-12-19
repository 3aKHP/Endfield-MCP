/**
 * Single-writer lock for a generation store.
 *
 * The lock is a directory created with an atomic `mkdir`, holding an `owner`
 * file with the writer's pid and start time. A lock whose owner process is
 * gone, or that is older than any bounded install can take, is stale and is
 * taken over. Taking over is itself atomic (a rename), so two processes that
 * notice the same stale lock cannot both end up holding the store.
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
const POLL_MS = 200;
const DEFAULT_WAIT_MS = 3_000;

export class LockBusyError extends Error {}

interface Owner {
  pid: number;
  at: number;
}

function isStale(lock: string): boolean {
  let age: number;
  try {
    age = Date.now() - statSync(lock).mtimeMs;
  } catch {
    return false; // removed meanwhile: simply retry
  }
  if (age > LOCK_STALE_AFTER_MS) return true;
  try {
    const owner = JSON.parse(
      readFileSync(join(lock, "owner"), "utf8"),
    ) as Partial<Owner>;
    return typeof owner.pid !== "number" || !processAlive(owner.pid);
  } catch {
    return false; // too young to carry a readable owner yet
  }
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
        throw new LockBusyError("另一个进程正在安装或更新文本快照，请稍后重试");
      }
      await Bun.sleep(POLL_MS);
    }
  }
  writeFileSync(
    join(lock, "owner"),
    JSON.stringify({ pid: process.pid, at: Date.now() }),
  );
  try {
    return await run();
  } finally {
    withFsRetrySync(() => rmSync(lock, { recursive: true, force: true }));
  }
}

function takeover(lock: string): void {
  const aside = `${lock}.stale-${randomUUID()}`;
  try {
    withFsRetrySync(() => renameSync(lock, aside));
  } catch {
    return; // another process took it over first
  }
  withFsRetrySync(() => rmSync(aside, { recursive: true, force: true }));
}
