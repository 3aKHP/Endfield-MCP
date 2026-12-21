/**
 * High-level artwork store operations: rollback, verify, lease-protected
 * export, and 4-bucket disk usage accounting. Re-exported from `store.ts`.
 */

import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { atomicWriteFile } from "../store/fsRetry.js";
import {
  assertDistinctStorePaths,
  assertStoreKind,
  isOutsidePath,
  resolveCanonicalPath,
} from "../store/storeKind.js";
import {
  hasValidImageMagic,
  sha256Hex,
  type ArtworkVariantName,
} from "./contract.js";
import { acquireArtworkLease, scanLiveArtworkLeases } from "./leases.js";
import { withArtworkLock } from "./lock.js";
import {
  loadInstalledGeneration,
  readArtworkState,
  resolveEffectiveGenerationDirName,
  resolvePinnedGenerationDirNames,
  writeArtworkStateAtomic,
  type ArtworkStoreState,
  type InstalledArtworkGeneration,
} from "./storeCore.js";
import {
  assertSafeCasObjectPath,
  collectSyncedObjects,
  scanPhysicalObjects,
  verifyRequiredCasObjects,
} from "./storeObjects.js";

export interface ArtworkDiskUsage {
  protectedSyncBytes: number;
  rollbackAndLeaseBytes: number;
  evictableCacheBytes: number;
  totalObjectsBytes: number;
  activeLeaseCount: number;
}
export type ArtworkDiskAccounting = ArtworkDiskUsage;

export interface ArtworkVerifyResult {
  dirName: string;
  tag: string;
  generation: string;
  checkedObjects: number;
  deep: boolean;
}

export interface ArtworkExportResult {
  artworkId: string;
  variant: ArtworkVariantName;
  mime: "image/webp" | "image/png";
  sha256: string;
  bytes: number;
  outPath: string;
  generation: string;
  tag: string;
}

/** Verify all synced CAS objects of an installed generation. */
export const verifySyncedObjects = (
  home: string,
  gen: InstalledArtworkGeneration,
  deep: boolean,
): Promise<number> => verifyRequiredCasObjects(home, gen, { deep });

/** Swap `current` back to `previous` atomically under `.lock` after full deep SHA-256 + magic verification. */
export async function rollbackArtworkStore(
  home: string,
  options: { storyHome?: string } = {},
): Promise<ArtworkStoreState> {
  if (options.storyHome) await assertDistinctStorePaths(options.storyHome, home);
  await assertStoreKind(home, "artwork", { create: false, requireExisting: true });
  return withArtworkLock(home, async () => {
    const state = await readArtworkState(home);
    if (!state?.previous) {
      throw new Error("没有可回退的上一代图片资产（state.previous 为空）");
    }
    const prev = await loadInstalledGeneration(home, state.previous);
    if (!prev) {
      throw new Error(`上一代图片资产 ${state.previous} 不完整或校验失败，无法回退`);
    }
    await verifySyncedObjects(home, prev, true);
    const next: ArtworkStoreState = {
      ...state,
      current: state.previous,
      previous: state.current,
      updatedAt: Date.now(),
    };
    await writeArtworkStateAtomic(home, next);
    return next;
  });
}

/** Verify the effective generation invariants and synced objects (optionally recomputing SHA-256 & magic). */
export async function verifyArtworkStore(
  home: string,
  options: { deep?: boolean; envPin?: string | null } = {},
): Promise<ArtworkVerifyResult> {
  await assertStoreKind(home, "artwork", { create: false, requireExisting: true });
  const state = await readArtworkState(home);
  const effectiveDir = await resolveEffectiveGenerationDirName(
    home,
    state,
    options.envPin ?? null,
  );
  if (!effectiveDir) {
    throw new Error(
      options.envPin
        ? `未找到与固定代际「${options.envPin}」匹配的已安装图片资产，无法校验`
        : "当前没有已激活的图片资产代际，无法校验",
    );
  }
  const gen = await loadInstalledGeneration(home, effectiveDir);
  if (!gen) {
    throw new Error(`图片资产代际 ${effectiveDir} 不完整或校验失败，无法校验`);
  }
  const deep = Boolean(options.deep);
  const checkedObjects = await verifySyncedObjects(home, gen, deep);
  return {
    dirName: gen.dirName,
    tag: gen.tag,
    generation: gen.generation,
    checkedObjects,
    deep,
  };
}

const SQLITE_SIDECAR_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;

/**
 * Reject export targets resolving inside `protectedRoots`, pointing at an
 * existing dir/symlink, or colliding with `storyDb` and its SQLite sidecars
 * (`-wal`, `-shm`, `-journal`) across BOTH configured and canonical paths.
 */
export async function assertSafeExportDestination(
  outPath: string,
  protectedRoots: ReadonlyArray<{ path: string; label: string }>,
  protectedDb?: string | null,
): Promise<string> {
  const resolvedOut = resolve(outPath);
  const existing = await lstat(resolvedOut).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (existing?.isSymbolicLink()) {
    throw new Error(`导出路径不能为符号链接：${outPath}`);
  }
  if (existing?.isDirectory()) {
    throw new Error(`导出路径不能为已存在的目录：${outPath}`);
  }
  const normalizePath = (p: string) =>
    process.platform === "win32" ? p.toLowerCase() : p;
  const realOut = normalizePath(await resolveCanonicalPath(resolvedOut));
  for (const root of protectedRoots) {
    const realRoot = normalizePath(await resolveCanonicalPath(root.path));
    const rel = relative(realRoot, realOut);
    if (rel === "" || !isOutsidePath(rel)) {
      throw new Error(`导出路径不能位于${root.label}目录内部，已拒绝写入：${outPath}`);
    }
  }
  if (protectedDb) {
    const dbBases = new Set<string>([
      resolve(protectedDb),
      await resolveCanonicalPath(protectedDb),
    ]);
    for (const base of dbBases) {
      for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
        const realProtected = normalizePath(
          await resolveCanonicalPath(`${base}${suffix}`),
        );
        if (realOut === realProtected) {
          throw new Error(
            suffix
              ? `导出路径不能覆盖文本快照数据库附属文件（${suffix}），已拒绝写入：${outPath}`
              : `导出路径不能覆盖文本快照数据库文件（EF_STORY_DB），已拒绝写入：${outPath}`,
          );
        }
      }
    }
  }
  return resolvedOut;
}

/**
 * Acquire ONE generation lease on the effective generation, verify
 * `(art.group, variant)` is in `gen.synced.entries`, validate `objects/` root +
 * shard + file are NOT symlinks, verify SHA-256 & magic, and write atomically
 * to `outPath` (always releasing the lease in `finally`).
 */
export async function exportArtworkFromStore(
  home: string,
  artworkId: string,
  variant: ArtworkVariantName,
  outPath: string,
  options: { envPin?: string | null; storyHome?: string; storyDb?: string | null } = {},
): Promise<ArtworkExportResult> {
  if (options.storyHome) await assertDistinctStorePaths(options.storyHome, home);
  await assertStoreKind(home, "artwork", { create: false, requireExisting: true });
  const protectedRoots: Array<{ path: string; label: string }> = [
    { path: home, label: "图片资产存储" },
  ];
  if (options.storyHome) {
    protectedRoots.push({ path: options.storyHome, label: "文本快照存储" });
  }
  const resolvedOut = await assertSafeExportDestination(
    outPath,
    protectedRoots,
    options.storyDb,
  );

  const state = await readArtworkState(home);
  const effectiveDir = await resolveEffectiveGenerationDirName(
    home,
    state,
    options.envPin ?? null,
  );
  if (!effectiveDir) {
    throw new Error(
      options.envPin
        ? `未找到与固定代际「${options.envPin}」匹配的已安装图片资产，无法导出`
        : "当前没有已激活的图片资产代际，无法导出",
    );
  }

  const lease = await acquireArtworkLease(home, effectiveDir);
  try {
    const gen = await loadInstalledGeneration(home, effectiveDir);
    if (!gen) {
      throw new Error(`图片资产代际 ${effectiveDir} 不完整或校验失败，无法导出`);
    }
    const art = gen.index.artworks.find((a) => a.id === artworkId);
    if (!art) throw new Error(`当前代际中未找到作品「${artworkId}」`);
    const isSynced = gen.synced.entries.some(
      (e) => e.group === art.group && e.variant === variant,
    );
    if (!isSynced) {
      throw new Error(
        `作品「${artworkId}」所属范围（${art.group}:${variant}）不在代际 ${gen.tag} 已同步清单中，无法导出`,
      );
    }
    const meta = art.variants[variant];
    const objPath = await assertSafeCasObjectPath(home, meta.sha256, meta.mime);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(objPath));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Error(`作品「${artworkId}」的 ${variant} 档尚未同步到本地对象仓`);
      }
      throw err;
    }
    if (
      bytes.length !== meta.bytes ||
      !hasValidImageMagic(bytes, meta.mime) ||
      sha256Hex(bytes) !== meta.sha256
    ) {
      throw new Error(`作品「${artworkId}」的 ${variant} 档本地对象完整性校验失败`);
    }
    await atomicWriteFile(
      `${resolvedOut}.${randomUUID()}.tmp`,
      resolvedOut,
      bytes,
      false,
    );
    return {
      artworkId,
      variant,
      mime: meta.mime,
      sha256: meta.sha256,
      bytes: bytes.length,
      outPath: resolvedOut,
      generation: gen.generation,
      tag: gen.tag,
    };
  } finally {
    await lease.release();
  }
}

/** Compute 4-bucket disk accounting and active lease count without mutating disk. */
export async function measureArtworkDiskUsage(
  home: string,
  options: { envPin?: string | null } = {},
): Promise<ArtworkDiskUsage> {
  const physical = await scanPhysicalObjects(home);
  const state = await readArtworkState(home).catch(() => null);
  const leases = await scanLiveArtworkLeases(home, { pruneStale: false });
  const currentGen = state?.current
    ? await loadInstalledGeneration(home, state.current)
    : null;
  const currentKeys = currentGen
    ? new Set(collectSyncedObjects(currentGen).keys())
    : new Set<string>();
  const secondaryDirs = new Set<string>([
    ...(state?.previous ? [state.previous] : []),
    ...(await resolvePinnedGenerationDirNames(home, state?.pin ?? null)),
    ...(await resolvePinnedGenerationDirNames(home, options.envPin ?? null)),
    ...leases.active.map((l) => l.generationDir),
  ]);
  if (state?.current) secondaryDirs.delete(state.current);
  const secondaryKeys = new Set<string>();
  for (const dirName of secondaryDirs) {
    const gen = await loadInstalledGeneration(home, dirName);
    if (gen) {
      for (const key of collectSyncedObjects(gen).keys()) {
        if (!currentKeys.has(key)) secondaryKeys.add(key);
      }
    }
  }
  let protectedSyncBytes = 0;
  let rollbackAndLeaseBytes = 0;
  let evictableCacheBytes = 0;
  let totalObjectsBytes = 0;
  for (const [key, size] of physical) {
    totalObjectsBytes += size;
    if (currentKeys.has(key)) protectedSyncBytes += size;
    else if (secondaryKeys.has(key)) rollbackAndLeaseBytes += size;
    else evictableCacheBytes += size;
  }
  return {
    protectedSyncBytes,
    rollbackAndLeaseBytes,
    evictableCacheBytes,
    totalObjectsBytes,
    activeLeaseCount: leases.active.length,
  };
}
