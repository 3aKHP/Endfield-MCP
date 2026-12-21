/**
 * Three-step safe garbage collection (`prune`) for the artwork asset store:
 *   1. Quarantine unprotected valid generations (non-symlink dirs) and CAS
 *      objects into `quarantine/`
 *   2. Re-scan live leases and live transaction intents (and re-evaluate
 *      preexisting quarantine entries) inside a rollback-protected block; on
 *      ANY conflict or thrown error, restore quarantined items before exiting
 *   3. Delete quarantined items via `withFsRetry`; any Windows lock failure
 *      remains in `quarantine/` for a future prune pass.
 */

import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { withFsRetry } from "../store/fsRetry.js";
import {
  StoreKindMismatchError, assertDistinctStorePaths, assertNotSymlink,
  assertStoreKind, lstatNotSymlink,
} from "../store/storeKind.js";
import { CAS_OBJECT_KEY_RE } from "./constants.js";
import { scanLiveArtworkLeases, scanLiveArtworkTxIntents } from "./leases.js";
import { withArtworkLock } from "./lock.js";
import {
  collectSyncedObjects, isValidGenerationDirName, loadInstalledGeneration,
  readArtworkState, resolvePinnedGenerationDirNames, scanPhysicalObjects,
  type ArtworkStoreState,
} from "./store.js";

const QUARANTINE_PREFIX_RE = /^(gen|obj)-([a-f0-9]{8})-(.+)$/;
const PROTECTED_SUBDIRS = ["generations", "objects", "leases", "quarantine", "tmp"] as const;

export interface PruneArtworkOptions {
  dryRun?: boolean;
  /** Process-level `EF_ARTWORK_PIN` tag to protect in addition to `state.pin`. */
  envPin?: string | null;
  /** Optional `EF_STORY_HOME` path checked for strict distinctness before touching disk. */
  storyHome?: string;
  /** Internal test hook invoked between Step 1 (quarantine) and Step 2 (re-check). */
  onBeforeRecheck?: () => Promise<void>;
}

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
  kind: "gen" | "obj"; label: string; src: string; dst: string; bytes: number;
}

type ParsedQuarantineEntry =
  | { kind: "gen"; genDirName: string }
  | { kind: "obj"; objectKey: string };

/**
 * Strictly parse a quarantine entry name:
 * - `gen-<8hex>-<rest>`: `<rest>` MUST pass `isValidGenerationDirName`
 * - `obj-<8hex>-<rest>`: `<rest>` MUST pass `CAS_OBJECT_KEY_RE`
 * Any other entry (e.g. `gen-deadbeef-family-photos`) returns `null` and is never deleted.
 */
export function parseQuarantineEntryName(name: string): ParsedQuarantineEntry | null {
  const m = QUARANTINE_PREFIX_RE.exec(name);
  if (!m) return null;
  const kind = m[1]!;
  const rest = m[3]!;
  if (kind === "gen") {
    return isValidGenerationDirName(rest) ? { kind: "gen", genDirName: rest } : null;
  }
  const objMatch = CAS_OBJECT_KEY_RE.exec(rest);
  if (!objMatch) return null;
  const sha = objMatch[1]!;
  return { kind: "obj", objectKey: `${sha.slice(0, 2)}/${rest}` };
}

function abortResult(dryRun: boolean, reason: string, quarantinedRemaining = 0): PruneArtworkResult {
  return {
    aborted: true, abortReason: reason, removedGenerations: [],
    removedObjects: 0, quarantinedRemaining, reclaimedBytes: 0, dryRun,
  };
}

async function pathSizeBytes(target: string): Promise<number> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(target);
  } catch {
    return 0;
  }
  if (info.isSymbolicLink()) return 0;
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  let total = 0;
  const children = await readdir(target).catch(() => [] as string[]);
  for (const child of children) total += await pathSizeBytes(join(target, child));
  return total;
}

async function dirEntryCount(dir: string): Promise<number> {
  try {
    return (await readdir(dir)).length;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
    throw err;
  }
}

async function restoreQuarantined(
  items: QuarantinedItem[],
): Promise<{ failed: string[] }> {
  const failed: string[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    try {
      await mkdir(dirname(item.src), { recursive: true });
      await withFsRetry(() => rename(item.dst, item.src));
    } catch (err) {
      failed.push(`${item.label}（${err instanceof Error ? err.message : String(err)}）`);
    }
  }
  return { failed };
}

/** Return ONLY real non-symlink subdirectories inside `generations/` (never regular files). */
async function readInstalledGenDirNames(genRoot: string): Promise<string[]> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(genRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  if (info.isSymbolicLink()) {
    throw new StoreKindMismatchError(
      "存储路径包含非法符号链接（generations），已拒绝访问或删除",
    );
  }
  if (!info.isDirectory()) throw new Error("generations 不是目录");
  const names = (await readdir(genRoot)).filter((d) => !d.startsWith("."));
  const dirs: string[] = [];
  for (const name of names) {
    const entryInfo = await lstatNotSymlink(
      join(genRoot, name),
      `generations/${name}`,
    );
    if (entryInfo?.isDirectory()) dirs.push(name);
  }
  return dirs;
}

async function runPruneBody(
  home: string,
  dryRun: boolean,
  envPin: string | null,
  onBeforeRecheck?: () => Promise<void>,
): Promise<PruneArtworkResult> {
  const quarantineRoot = join(home, "quarantine");
  for (const sub of PROTECTED_SUBDIRS) await assertNotSymlink(join(home, sub), sub);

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

  const genRoot = join(home, "generations");
  const allGenEntries = await readInstalledGenDirNames(genRoot);
  const physical = await scanPhysicalObjects(home);
  const quarantineCount = await dirEntryCount(quarantineRoot);
  if (
    state === null &&
    (allGenEntries.length > 0 || physical.size > 0 || quarantineCount > 0)
  ) {
    return abortResult(
      dryRun,
      "状态文件 state.json 缺失，但存储目录中仍存在代际、对象或隔离区文件，无法确认受保护集合，已安全中止清理",
      quarantineCount,
    );
  }

  const leaseScan = await scanLiveArtworkLeases(home, { pruneStale: !dryRun });
  if (leaseScan.unreadable.length > 0) {
    return abortResult(
      dryRun,
      `发现 ${leaseScan.unreadable.length} 个损坏或不可读的读租约文件，已安全中止清理`,
      quarantineCount,
    );
  }
  const txScan = await scanLiveArtworkTxIntents(home);
  if (txScan.unreadable.length > 0) {
    return abortResult(
      dryRun,
      `发现 ${txScan.unreadable.length} 个损坏或不可读的进行中事务清单（tx-intent.json），已安全中止清理`,
      quarantineCount,
    );
  }

  const strictProtectedDirs = new Set<string>();
  if (state?.current) strictProtectedDirs.add(state.current);
  try {
    for (const pinned of await resolvePinnedGenerationDirNames(home, state?.pin ?? null, {
      strict: true,
    })) {
      strictProtectedDirs.add(pinned);
    }
    for (const pinned of await resolvePinnedGenerationDirNames(home, envPin, {
      strict: true,
    })) {
      strictProtectedDirs.add(pinned);
    }
  } catch (err) {
    if (err instanceof StoreKindMismatchError) throw err;
    return abortResult(
      dryRun,
      `解析固定代际保护集合失败，已安全中止清理：${err instanceof Error ? err.message : String(err)}`,
      quarantineCount,
    );
  }
  for (const lease of leaseScan.active) {
    strictProtectedDirs.add(lease.generationDir);
  }
  const protectedDirs = new Set<string>(strictProtectedDirs);
  if (state?.previous) protectedDirs.add(state.previous);

  const protectedObjects = new Set<string>(txScan.protectedObjects);
  for (const dirName of protectedDirs) {
    const genPath = join(genRoot, dirName);
    let genInfo: Awaited<ReturnType<typeof lstat>>;
    try {
      genInfo = await lstat(genPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (strictProtectedDirs.has(dirName)) {
          return abortResult(
            dryRun,
            `受保护代际 ${dirName} 不存在，无法确定其依赖对象集合，已安全中止清理`,
            await dirEntryCount(quarantineRoot),
          );
        }
        continue;
      }
      return abortResult(
        dryRun,
        `无法读取受保护代际 ${dirName}：${err instanceof Error ? err.message : String(err)}，已安全中止清理`,
        await dirEntryCount(quarantineRoot),
      );
    }
    if (genInfo.isSymbolicLink()) {
      throw new StoreKindMismatchError(
        `存储路径包含非法符号链接（generations/${dirName}），已拒绝访问或删除`,
      );
    }
    if (!genInfo.isDirectory()) {
      return abortResult(
        dryRun,
        `受保护代际 ${dirName} 不是有效目录，已安全中止清理`,
        await dirEntryCount(quarantineRoot),
      );
    }
    const gen = await loadInstalledGeneration(home, dirName);
    if (!gen) {
      return abortResult(
        dryRun,
        `受保护代际 ${dirName} 不完整或校验失败，无法确定其依赖对象集合，已安全中止清理`,
        await dirEntryCount(quarantineRoot),
      );
    }
    const syncedObjs = collectSyncedObjects(gen);
    if (syncedObjs.size === 0) {
      return abortResult(
        dryRun,
        `受保护代际 ${dirName} 未声明任何有效对象，已安全中止清理`,
        await dirEntryCount(quarantineRoot),
      );
    }
    for (const key of syncedObjs.keys()) protectedObjects.add(key);
  }

  // Strictly only touch validated artwork generation directory names; skip unknown non-store entries.
  const unprotectedGens = allGenEntries
    .filter((d) => isValidGenerationDirName(d) && !protectedDirs.has(d))
    .sort();
  const unprotectedObjs: Array<{ key: string; bytes: number }> = [];
  for (const [key, bytes] of physical) {
    if (!protectedObjects.has(key)) unprotectedObjs.push({ key, bytes });
  }
  unprotectedObjs.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  if (dryRun) {
    let reclaimable = 0;
    for (const name of unprotectedGens) {
      reclaimable += await pathSizeBytes(join(genRoot, name));
    }
    for (const obj of unprotectedObjs) reclaimable += obj.bytes;
    return {
      aborted: false,
      removedGenerations: unprotectedGens,
      removedObjects: unprotectedObjs.length,
      quarantinedRemaining: await dirEntryCount(quarantineRoot),
      reclaimedBytes: reclaimable,
      dryRun: true,
    };
  }

  await mkdir(quarantineRoot, { recursive: true });
  const preexisting = (await readdir(quarantineRoot)).filter(
    (name) => parseQuarantineEntryName(name) !== null,
  );

  // Step 1: Move unprotected valid generations and CAS objects into quarantine/.
  const runId = randomUUID().slice(0, 8);
  const quarantined: QuarantinedItem[] = [];
  const quarantinedGenSet = new Set<string>();
  const quarantinedObjSet = new Set<string>();

  for (const name of unprotectedGens) {
    const src = join(genRoot, name);
    const dst = join(quarantineRoot, `gen-${runId}-${name}`);
    const bytes = await pathSizeBytes(src);
    try {
      await withFsRetry(() => rename(src, dst));
      quarantined.push({ kind: "gen", label: name, src, dst, bytes });
      quarantinedGenSet.add(name);
    } catch {
      /* Leave in place if locked; next prune will retry. */
    }
  }
  for (const obj of unprotectedObjs) {
    const [shard, file] = obj.key.split("/");
    if (!shard || !file) continue;
    const src = join(home, "objects", shard, file);
    const dst = join(quarantineRoot, `obj-${runId}-${file}`);
    try {
      await withFsRetry(() => rename(src, dst));
      quarantined.push({ kind: "obj", label: obj.key, src, dst, bytes: obj.bytes });
      quarantinedObjSet.add(obj.key);
    } catch {
      /* Leave in place if locked; next prune will retry. */
    }
  }

  // Step 2: Re-check live leases, live tx intents, and preexisting quarantine entries.
  // ANY thrown error (e.g. EACCES on tmp/) MUST restore quarantined entries before exiting!
  const preexistingTargets: Array<{ target: string; bytes: number }> = [];
  try {
    if (onBeforeRecheck) await onBeforeRecheck();
    const recheckLeases = await scanLiveArtworkLeases(home, { pruneStale: true });
    const recheckTx = await scanLiveArtworkTxIntents(home);
    const newLeaseConflicts = recheckLeases.active.some(
      (lease) =>
        quarantinedGenSet.has(lease.generationDir) ||
        !protectedDirs.has(lease.generationDir),
    );
    const newTxConflicts = [...recheckTx.protectedObjects].some((k) =>
      quarantinedObjSet.has(k),
    );

    if (
      recheckLeases.unreadable.length > 0 ||
      recheckTx.unreadable.length > 0 ||
      newLeaseConflicts ||
      newTxConflicts
    ) {
      const restored = await restoreQuarantined(quarantined);
      let reason =
        recheckLeases.unreadable.length > 0
          ? `隔离复核期间出现 ${recheckLeases.unreadable.length} 个不可读租约文件，已回滚隔离并中止删除`
          : recheckTx.unreadable.length > 0
            ? `隔离复核期间出现 ${recheckTx.unreadable.length} 个不可读事务清单，已回滚隔离并中止删除`
            : newLeaseConflicts
              ? "隔离复核期间出现新的活跃读租约引用已隔离代际，已回滚隔离并中止删除"
              : "隔离复核期间出现新的进行中事务引用已隔离对象，已回滚隔离并中止删除";
      if (restored.failed.length > 0) {
        reason += `；但回滚恢复时有 ${restored.failed.length} 项失败（${restored.failed.slice(0, 5).join("、")}），这些文件仍保留在 quarantine/ 中`;
      }
      return abortResult(false, reason, await dirEntryCount(quarantineRoot));
    }

    const effectiveProtectedDirs = new Set<string>([
      ...protectedDirs,
      ...recheckLeases.active.map((l) => l.generationDir),
    ]);
    const effectiveProtectedObjects = new Set<string>([
      ...protectedObjects,
      ...recheckTx.protectedObjects,
    ]);

    for (const leftover of preexisting) {
      const parsed = parseQuarantineEntryName(leftover);
      if (!parsed) continue;
      const target = join(quarantineRoot, leftover);
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        throw err;
      }
      if (info.isSymbolicLink()) continue;
      if (parsed.kind === "gen") {
        if (!info.isDirectory()) continue;
        if (effectiveProtectedDirs.has(parsed.genDirName)) continue;
      } else {
        if (!info.isFile()) continue;
        if (effectiveProtectedObjects.has(parsed.objectKey)) continue;
      }
      preexistingTargets.push({ target, bytes: await pathSizeBytes(target) });
    }
  } catch (err) {
    const restored = await restoreQuarantined(quarantined);
    if (restored.failed.length > 0) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${msg}（隔离回滚时有 ${restored.failed.length} 项恢复失败：${restored.failed.slice(0, 5).join("、")}）`,
      );
    }
    throw err;
  }

  // Step 3: Permanently delete quarantined items and verified unprotected leftover entries.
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
      /* Windows transient lock: stays in quarantine/ for next prune. */
    }
  }
  for (const leftover of preexistingTargets) {
    try {
      await withFsRetry(() => rm(leftover.target, { recursive: true, force: true }));
      reclaimedBytes += leftover.bytes;
    } catch {
      /* Still locked; keep in quarantine/ for next prune. */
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
}

/**
 * Safely reclaim unreferenced generations and CAS objects.
 * Requires an established `.store-kind === "artwork"` (returns clean no-op if
 * `home` does not exist), performs zero filesystem mutations when `dryRun: true`,
 * and aborts fail-closed if protection metadata is missing or unreadable.
 */
export async function pruneArtworkStore(
  home: string,
  options: PruneArtworkOptions = {},
): Promise<PruneArtworkResult> {
  const dryRun = Boolean(options.dryRun);
  if (options.storyHome) await assertDistinctStorePaths(options.storyHome, home);
  try {
    const info = await lstat(home);
    if (info.isSymbolicLink()) {
      throw new StoreKindMismatchError("图片资产根目录不能是符号链接，已拒绝清理");
    }
  } catch (err) {
    if (err instanceof StoreKindMismatchError) throw err;
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { aborted: false, removedGenerations: [], removedObjects: 0, quarantinedRemaining: 0, reclaimedBytes: 0, dryRun };
    }
    throw err;
  }

  await assertStoreKind(home, "artwork", { create: false, requireExisting: true });
  return dryRun
    ? runPruneBody(home, true, options.envPin ?? null, options.onBeforeRecheck)
    : withArtworkLock(home, () =>
        runPruneBody(home, false, options.envPin ?? null, options.onBeforeRecheck),
      );
}
