/**
 * Three-step safe garbage collection (`prune`) for the artwork asset store:
 *   1. Quarantine unprotected generations and CAS objects into `quarantine/`
 *   2. Re-scan live leases; if a new lease targets any quarantined generation
 *      or any lease is unreadable, restore everything and abort before deleting
 *   3. Delete quarantined items via `withFsRetry`; any Windows lock failure
 *      remains in `quarantine/` for a future prune pass.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withFsRetry } from "../reading/fsRetry.js";
import { scanLiveArtworkLeases } from "./leases.js";
import { withArtworkLock } from "./lock.js";
import {
  collectSyncedObjects,
  loadInstalledGeneration,
  readArtworkState,
  resolvePinnedDirNames,
  scanPhysicalObjects,
  type ArtworkStoreState,
} from "./store.js";
import { assertStoreKind } from "./storeKind.js";

export interface PruneArtworkResult {
  aborted: boolean;
  abortReason?: string;
  removedGenerations: string[];
  removedObjects: number;
  quarantinedRemaining: number;
  reclaimedBytes: number;
  dryRun: boolean;
}

interface QuarantinedItem {
  kind: "gen" | "obj";
  label: string;
  src: string;
  dst: string;
  bytes: number;
}

function abortResult(dryRun: boolean, reason: string, quarantinedRemaining = 0): PruneArtworkResult {
  return {
    aborted: true,
    abortReason: reason,
    removedGenerations: [],
    removedObjects: 0,
    quarantinedRemaining,
    reclaimedBytes: 0,
    dryRun,
  };
}

async function pathSizeBytes(target: string): Promise<number> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(target);
  } catch {
    return 0;
  }
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  let total = 0;
  let children: string[];
  try {
    children = await readdir(target);
  } catch {
    return 0;
  }
  for (const child of children) {
    total += await pathSizeBytes(join(target, child));
  }
  return total;
}

async function dirEntryCount(dir: string): Promise<number> {
  try {
    return (await readdir(dir)).length;
  } catch {
    return 0;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function restoreQuarantined(items: QuarantinedItem[]): Promise<void> {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    await mkdir(dirname(item.src), { recursive: true }).catch(() => undefined);
    await withFsRetry(() => rename(item.dst, item.src)).catch(() => undefined);
  }
}

/**
 * Safely reclaim unreferenced generations and CAS objects under `<home>/.lock`.
 * Aborts immediately without deleting anything if `state.json` is corrupt or
 * any lease file is unreadable/malformed.
 */
export async function pruneArtworkStore(
  home: string,
  options: { dryRun?: boolean } = {},
): Promise<PruneArtworkResult> {
  const dryRun = Boolean(options.dryRun);
  await assertStoreKind(home, "artwork", { create: false });

  return withArtworkLock(home, async () => {
    const quarantineRoot = join(home, "quarantine");

    let state: ArtworkStoreState | null;
    try {
      state = await readArtworkState(home);
    } catch (err) {
      return abortResult(
        dryRun,
        `状态文件 state.json 损坏或不可读，已安全中止清理：${err instanceof Error ? err.message : String(err)}`,
        await dirEntryCount(quarantineRoot),
      );
    }

    const leaseScan = await scanLiveArtworkLeases(home);
    if (leaseScan.unreadable.length > 0) {
      return abortResult(
        dryRun,
        `发现 ${leaseScan.unreadable.length} 个损坏或不可读的读租约文件，已安全中止清理`,
        await dirEntryCount(quarantineRoot),
      );
    }

    const protectedDirs = new Set<string>();
    if (state?.current) protectedDirs.add(state.current);
    if (state?.previous) protectedDirs.add(state.previous);
    for (const pinned of await resolvePinnedDirNames(home, state?.pin ?? null)) {
      protectedDirs.add(pinned);
    }
    for (const lease of leaseScan.active) {
      protectedDirs.add(lease.generationDir);
    }

    const protectedObjects = new Set<string>();
    for (const dirName of protectedDirs) {
      const genPath = join(home, "generations", dirName);
      if (!(await exists(genPath))) continue;
      const gen = await loadInstalledGeneration(home, dirName);
      if (!gen) {
        return abortResult(
          dryRun,
          `受保护代际 ${dirName} 不完整或校验失败，无法确定其依赖对象集合，已安全中止清理`,
          await dirEntryCount(quarantineRoot),
        );
      }
      for (const key of collectSyncedObjects(gen).keys()) {
        protectedObjects.add(key);
      }
    }

    const genRoot = join(home, "generations");
    let installedDirs: string[] = [];
    try {
      installedDirs = (await readdir(genRoot)).filter((d) => !d.startsWith("."));
    } catch {
      installedDirs = [];
    }
    const unprotectedGens = installedDirs.filter((d) => !protectedDirs.has(d)).sort();

    const physical = await scanPhysicalObjects(home);
    const unprotectedObjs: Array<{ key: string; bytes: number }> = [];
    for (const [key, bytes] of physical) {
      if (!protectedObjects.has(key)) {
        unprotectedObjs.push({ key, bytes });
      }
    }
    unprotectedObjs.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    if (dryRun) {
      let reclaimable = 0;
      for (const name of unprotectedGens) {
        reclaimable += await pathSizeBytes(join(genRoot, name));
      }
      for (const obj of unprotectedObjs) {
        reclaimable += obj.bytes;
      }
      return {
        aborted: false,
        removedGenerations: unprotectedGens,
        removedObjects: unprotectedObjs.length,
        quarantinedRemaining: await dirEntryCount(quarantineRoot),
        reclaimedBytes: reclaimable,
        dryRun: true,
      };
    }

    // Record pre-existing quarantine entries so we can retry removing them in step 3.
    await mkdir(quarantineRoot, { recursive: true });
    const preexisting = new Set(await readdir(quarantineRoot).catch(() => [] as string[]));

    // Step 1: Move unprotected generations and objects into quarantine/.
    const runId = randomUUID().slice(0, 8);
    const quarantined: QuarantinedItem[] = [];
    const quarantinedGenSet = new Set<string>();

    for (const name of unprotectedGens) {
      const src = join(genRoot, name);
      const dst = join(quarantineRoot, `gen-${runId}-${name}`);
      const bytes = await pathSizeBytes(src);
      try {
        await withFsRetry(() => rename(src, dst));
        quarantined.push({ kind: "gen", label: name, src, dst, bytes });
        quarantinedGenSet.add(name);
      } catch {
        // Leave in place if locked; next prune will retry.
      }
    }

    for (const obj of unprotectedObjs) {
      const [shard, file] = obj.key.split("/");
      if (!shard || !file) continue;
      const src = join(home, "objects", shard, file);
      const dst = join(quarantineRoot, `obj-${runId}-${shard}-${file}`);
      try {
        await withFsRetry(() => rename(src, dst));
        quarantined.push({ kind: "obj", label: obj.key, src, dst, bytes: obj.bytes });
      } catch {
        // Leave in place if locked; next prune will retry.
      }
    }

    // Step 2: Re-check live leases before permanent deletion.
    const recheck = await scanLiveArtworkLeases(home);
    const newLeaseConflicts = recheck.active.some(
      (lease) =>
        quarantinedGenSet.has(lease.generationDir) || !protectedDirs.has(lease.generationDir),
    );
    if (recheck.unreadable.length > 0 || newLeaseConflicts) {
      await restoreQuarantined(quarantined);
      const reason =
        recheck.unreadable.length > 0
          ? `隔离复核期间出现 ${recheck.unreadable.length} 个不可读租约文件，已回滚隔离并中止删除`
          : "隔离复核期间出现新的活跃读租约引用已隔离代际，已回滚隔离并中止删除";
      return abortResult(false, reason, await dirEntryCount(quarantineRoot));
    }

    // Step 3: Permanently delete quarantined items (and retry leftover entries).
    const removedGenerations: string[] = [];
    let removedObjects = 0;
    let reclaimedBytes = 0;

    for (const item of quarantined) {
      try {
        await withFsRetry(() => rm(item.dst, { recursive: true, force: true }));
        if (item.kind === "gen") removedGenerations.push(item.label);
        else removedObjects++;
        reclaimedBytes += item.bytes;
      } catch {
        // Windows transient lock: stays in quarantine/ for next prune.
      }
    }

    for (const leftover of preexisting) {
      const target = join(quarantineRoot, leftover);
      const bytes = await pathSizeBytes(target);
      try {
        await withFsRetry(() => rm(target, { recursive: true, force: true }));
        reclaimedBytes += bytes;
      } catch {
        // Still locked; keep in quarantine/ for next prune.
      }
    }

    return {
      aborted: false,
      removedGenerations,
      removedObjects,
      quarantinedRemaining: await dirEntryCount(quarantineRoot),
      reclaimedBytes,
      dryRun: false,
    };
  });
}
