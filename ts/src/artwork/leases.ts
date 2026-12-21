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
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withFsRetry } from "../reading/fsRetry.js";
import {
  processAlive,
  processNamespaceContext,
  processStartTime,
} from "../utils/process.js";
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

function isSafeDirSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\")
  );
}

async function isFilePresent(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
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
 * manifest and `synced.json` still exist.
 */
export async function acquireArtworkLease(
  home: string,
  generationDir: string,
): Promise<ArtworkLeaseHandle> {
  if (!isSafeDirSegment(generationDir)) {
    throw new Error(`非法的图片代际目录名：${generationDir}`);
  }
  const leasesDir = join(home, "leases");
  await mkdir(leasesDir, { recursive: true });

  const ns = processNamespaceContext();
  const bootShort = ns ? ns.bootId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) : "local";
  const rand = randomUUID().replace(/-/g, "").slice(0, 12);
  const id = `${process.pid}-${bootShort}-${rand}`;
  const leasePath = join(leasesDir, `${id}.json`);
  const tmpPath = join(leasesDir, `.tmp-${id}`);

  const record: ArtworkLeaseRecord = {
    id,
    generationDir,
    pid: process.pid,
    startTime: processStartTime(process.pid),
    bootId: ns?.bootId ?? null,
    pidNs: ns?.pidNs ?? null,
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
  const genPath = join(home, "generations", generationDir);
  const manifestOk = await isFilePresent(join(genPath, ARTWORK_FILES.manifest));
  const syncedOk = await isFilePresent(join(genPath, "synced.json"));
  if (!manifestOk || !syncedOk) {
    await withFsRetry(() => unlink(leasePath)).catch(() => undefined);
    throw new Error(`图片代际 ${generationDir} 在建立读租约期间已不存在或不完整`);
  }

  let released = false;
  const onExit = () => {
    if (released) return;
    try {
      unlinkSync(leasePath);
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
 * `unreadable` file names. Dead same-namespace leases are best-effort unlinked;
 * cross-namespace leases are conservatively retained in `active`.
 */
export async function scanLiveArtworkLeases(
  home: string,
): Promise<{ active: ArtworkLeaseRecord[]; unreadable: string[] }> {
  const leasesDir = join(home, "leases");
  let entries: string[];
  try {
    entries = await readdir(leasesDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { active: [], unreadable: [] };
    }
    return { active: [], unreadable: [leasesDir] };
  }

  const currentNs = processNamespaceContext();
  const curBoot = currentNs?.bootId ?? null;
  const curPidNs = currentNs?.pidNs ?? null;

  const active: ArtworkLeaseRecord[] = [];
  const unreadable: string[] = [];

  for (const name of entries) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const filePath = join(leasesDir, name);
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

    const sameNs = record.bootId === curBoot && record.pidNs === curPidNs;
    let dead = false;
    if (sameNs) {
      if (!processAlive(record.pid)) {
        dead = true;
      } else if (record.startTime !== null) {
        const currentStart = processStartTime(record.pid);
        if (currentStart !== null && currentStart !== record.startTime) {
          dead = true;
        }
      }
    }

    if (dead) {
      await withFsRetry(() => unlink(filePath)).catch(() => undefined);
    } else {
      active.push(record);
    }
  }

  return { active, unreadable };
}
