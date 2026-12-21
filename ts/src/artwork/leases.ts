/**
 * Persistent cross-process read leases for the artwork asset store.
 *
 * Readers acquire a lease file under `<home>/leases/` before serving a
 * generation, then re-verify that the generation directory still holds its
 * manifest and `synced.json` (preventing a race against concurrent `prune`).
 * Scanning preserves cross-namespace leases conservatively and reports any
 * unreadable or malformed lease file so `prune` can abort safely.
 */

import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile, withFsRetry, withFsRetrySync } from "../store/fsRetry.js";
import {
  currentProcessIdentity,
  isProcessIdentityDead,
  type ProcessIdentity,
} from "../store/process.js";
import { StoreKindMismatchError, assertNotSymlink } from "../store/storeKind.js";
import { ARTWORK_FILES } from "./contract.js";

export interface ArtworkLeaseRecord {
  id: string;
  generationDir: string;
  pid: number;
  startTime: string | null;
  bootId: string | null;
  pidNs: string | null;
  createdAt: number;
}

export interface ArtworkLeaseHandle {
  path: string;
  record: ArtworkLeaseRecord;
  release(): Promise<void>;
}

export const TX_INTENT_FILE = "tx-intent.json";
const VALID_CAS_KEY_RE = /^[a-f0-9]{2}\/[a-f0-9]{64}\.(webp|png)$/;

export interface ArtworkTxIntent extends ProcessIdentity {
  createdAt: number;
  objects: string[];
}

export interface ArtworkTxIntentInput extends Partial<ProcessIdentity> {
  createdAt?: number;
  objects: readonly string[];
}

export interface ScanArtworkLeasesOptions {
  /** Remove dead same-namespace lease files during scan (default `true`; set `false` for dry-run / read-only ops). */
  pruneStale?: boolean;
}

function isSafeDirSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\")
  );
}

async function isRegularFilePresent(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isFile() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

function parseLeaseRecord(raw: unknown): ArtworkLeaseRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    obj.id.length === 0 ||
    typeof obj.generationDir !== "string" ||
    !isSafeDirSegment(obj.generationDir) ||
    typeof obj.pid !== "number" ||
    !Number.isInteger(obj.pid) ||
    obj.pid <= 0 ||
    !(obj.startTime === null || typeof obj.startTime === "string") ||
    !(obj.bootId === null || typeof obj.bootId === "string") ||
    !(obj.pidNs === null || typeof obj.pidNs === "string") ||
    typeof obj.createdAt !== "number" ||
    !Number.isFinite(obj.createdAt)
  ) {
    return null;
  }
  return {
    id: obj.id,
    generationDir: obj.generationDir,
    pid: obj.pid,
    startTime: obj.startTime,
    bootId: obj.bootId,
    pidNs: obj.pidNs,
    createdAt: obj.createdAt,
  };
}

/**
 * Acquire a persistent read lease for `generationDir` under `<home>/leases/`.
 * Atomically writes the lease file first, then re-checks that the generation's
 * manifest and `synced.json` still exist as regular non-symlink files.
 */
export async function acquireArtworkLease(
  home: string,
  generationDir: string,
): Promise<ArtworkLeaseHandle> {
  if (!isSafeDirSegment(generationDir)) {
    throw new Error(`非法的图片代际目录名：${generationDir}`);
  }
  const leasesDir = join(home, "leases");
  const genRoot = join(home, "generations");
  const genPath = join(genRoot, generationDir);
  await assertNotSymlink(leasesDir, "leases");
  await assertNotSymlink(genRoot, "generations");
  await assertNotSymlink(genPath, generationDir);
  await mkdir(leasesDir, { recursive: true });

  const identity = currentProcessIdentity();
  const bootShort = identity.bootId
    ? identity.bootId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8)
    : "local";
  const rand = randomUUID().replace(/-/g, "").slice(0, 12);
  const id = `${identity.pid}-${bootShort}-${rand}`;
  const leasePath = join(leasesDir, `${id}.json`);
  const tmpPath = join(leasesDir, `.tmp-${id}`);

  const record: ArtworkLeaseRecord = {
    id,
    generationDir,
    ...identity,
    createdAt: Date.now(),
  };

  try {
    await writeFile(tmpPath, JSON.stringify(record), "utf8");
    await withFsRetry(() => rename(tmpPath, leasePath));
  } catch (err) {
    await withFsRetry(() => unlink(tmpPath)).catch(() => undefined);
    throw err;
  }

  // Re-verify the target generation still exists after our lease is visible on disk.
  const manifestOk = await isRegularFilePresent(join(genPath, ARTWORK_FILES.manifest));
  const syncedOk = await isRegularFilePresent(join(genPath, "synced.json"));
  if (!manifestOk || !syncedOk) {
    await withFsRetry(() => unlink(leasePath)).catch(() => undefined);
    throw new Error(`图片代际 ${generationDir} 在建立读租约期间已不存在或不完整`);
  }

  let released = false;
  const onExit = () => {
    if (released) return;
    try {
      withFsRetrySync(() => unlinkSync(leasePath));
      released = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") released = true;
    }
  };
  const release = async (): Promise<void> => {
    if (released) return;
    await withFsRetry(() => unlink(leasePath)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    released = true;
    process.off("exit", onExit);
  };
  process.once("exit", onExit);

  return { path: leasePath, record, release };
}

/**
 * Scan `<home>/leases/` and partition leases into live `active` records and
 * `unreadable` file names. Dead same-namespace leases are best-effort unlinked
 * when `options.pruneStale` is `true` (default); cross-namespace leases are
 * conservatively retained in `active`.
 */
export async function scanLiveArtworkLeases(
  home: string,
  options: ScanArtworkLeasesOptions = {},
): Promise<{ active: ArtworkLeaseRecord[]; unreadable: string[] }> {
  const pruneStale = options.pruneStale ?? true;
  const leasesDir = join(home, "leases");

  let dirInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    dirInfo = await lstat(leasesDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { active: [], unreadable: [] };
    }
    return { active: [], unreadable: [leasesDir] };
  }
  if (dirInfo.isSymbolicLink()) {
    throw new StoreKindMismatchError("存储路径包含非法符号链接（leases），已拒绝访问或删除");
  }
  if (!dirInfo.isDirectory()) {
    return { active: [], unreadable: [leasesDir] };
  }

  let entries: string[];
  try {
    entries = await readdir(leasesDir);
  } catch {
    return { active: [], unreadable: [leasesDir] };
  }

  const active: ArtworkLeaseRecord[] = [];
  const unreadable: string[] = [];

  for (const name of entries) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const filePath = join(leasesDir, name);
    let fileInfo: Awaited<ReturnType<typeof lstat>>;
    try {
      fileInfo = await lstat(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      unreadable.push(name);
      continue;
    }
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
      unreadable.push(name);
      continue;
    }

    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      unreadable.push(name);
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      unreadable.push(name);
      continue;
    }

    const record = parseLeaseRecord(parsed);
    if (!record) {
      unreadable.push(name);
      continue;
    }

    if (isProcessIdentityDead(record)) {
      if (pruneStale) {
        await withFsRetry(() => unlink(filePath)).catch(() => undefined);
      }
    } else {
      active.push(record);
    }
  }

  return { active, unreadable };
}

function parseTxIntentRecord(raw: unknown): ArtworkTxIntent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.pid !== "number" || !Number.isInteger(obj.pid) || obj.pid <= 0 ||
    !(obj.startTime === null || typeof obj.startTime === "string") ||
    !(obj.bootId === null || typeof obj.bootId === "string") ||
    !(obj.pidNs === null || typeof obj.pidNs === "string") ||
    typeof obj.createdAt !== "number" || !Number.isFinite(obj.createdAt) ||
    !Array.isArray(obj.objects) ||
    !obj.objects.every((k) => typeof k === "string" && VALID_CAS_KEY_RE.test(k) && k.slice(0, 2) === k.slice(3, 5))
  ) {
    return null;
  }
  return {
    pid: obj.pid,
    startTime: obj.startTime,
    bootId: obj.bootId,
    pidNs: obj.pidNs,
    createdAt: obj.createdAt,
    objects: [...(obj.objects as string[])],
  };
}

/**
 * Record an atomic `tx-intent.json` manifest inside `txDir` so concurrent GC
 * protects in-flight CAS objects while this transaction's process is alive.
 */
export async function writeTxIntent(
  txDir: string,
  intent: ArtworkTxIntentInput,
): Promise<ArtworkTxIntent> {
  const self = currentProcessIdentity();
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const key of intent.objects) {
    if (!VALID_CAS_KEY_RE.test(key) || key.slice(0, 2) !== key.slice(3, 5)) {
      throw new Error(`事务清单包含非法对象键：${key}`);
    }
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(key);
    }
  }
  const record: ArtworkTxIntent = {
    pid: intent.pid ?? self.pid,
    startTime: intent.startTime !== undefined ? intent.startTime : self.startTime,
    bootId: intent.bootId !== undefined ? intent.bootId : self.bootId,
    pidNs: intent.pidNs !== undefined ? intent.pidNs : self.pidNs,
    createdAt: intent.createdAt ?? Date.now(),
    objects: deduped,
  };
  await atomicWriteFile(
    join(txDir, `.${TX_INTENT_FILE}.${randomUUID()}.tmp`),
    join(txDir, TX_INTENT_FILE),
    `${JSON.stringify(record)}\n`,
    false,
  );
  return record;
}

/**
 * Scan `<home>/tmp/tx-<id>/tx-intent.json` and collect CAS keys protected by live
 * (or cross-namespace) transactions plus any unreadable/corrupt intent paths.
 */
export async function scanLiveArtworkTxIntents(
  home: string,
): Promise<{ protectedObjects: Set<string>; unreadable: string[] }> {
  const tmpRoot = join(home, "tmp");
  const protectedObjects = new Set<string>();
  const unreadable: string[] = [];
  let tmpInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    tmpInfo = await lstat(tmpRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { protectedObjects, unreadable };
    }
    throw err;
  }
  if (tmpInfo.isSymbolicLink()) {
    throw new StoreKindMismatchError("存储路径包含非法符号链接（tmp），已拒绝访问或删除");
  }
  if (!tmpInfo.isDirectory()) return { protectedObjects, unreadable: ["tmp"] };

  for (const name of await readdir(tmpRoot)) {
    if (!name.startsWith("tx-")) continue;
    const txDir = join(tmpRoot, name);
    let txInfo: Awaited<ReturnType<typeof lstat>>;
    try {
      txInfo = await lstat(txDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      unreadable.push(name);
      continue;
    }
    if (txInfo.isSymbolicLink()) {
      throw new StoreKindMismatchError(`存储路径包含非法符号链接（tmp/${name}），已拒绝访问或删除`);
    }
    if (!txInfo.isDirectory()) continue;

    const intentPath = join(txDir, TX_INTENT_FILE);
    let intentInfo: Awaited<ReturnType<typeof lstat>>;
    try {
      intentInfo = await lstat(intentPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      unreadable.push(`${name}/${TX_INTENT_FILE}`);
      continue;
    }
    if (intentInfo.isSymbolicLink() || !intentInfo.isFile()) {
      unreadable.push(`${name}/${TX_INTENT_FILE}`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(intentPath, "utf8"));
    } catch {
      unreadable.push(`${name}/${TX_INTENT_FILE}`);
      continue;
    }
    const intent = parseTxIntentRecord(parsed);
    if (!intent) {
      unreadable.push(`${name}/${TX_INTENT_FILE}`);
      continue;
    }
    if (!isProcessIdentityDead(intent)) {
      for (const key of intent.objects) protectedObjects.add(key);
    }
  }
  return { protectedObjects, unreadable };
}
