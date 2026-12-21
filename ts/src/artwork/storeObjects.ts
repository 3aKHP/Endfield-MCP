/**
 * Content-addressed object (`objects/`) operations, staging/commit,
 * verification, scanning, and disk-space helpers for the artwork asset store.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile, diskFreeBytes, withFsRetry } from "../store/fsRetry.js";
import { assertNotSymlink, lstatNotSymlink } from "../store/storeKind.js";
import {
  ARTWORK_DISK_HEADROOM_BYTES,
  ARTWORK_VARIANTS,
  VALID_CAS_FILE_RE,
  VALID_CAS_SHARD_RE,
} from "./constants.js";
import {
  hasValidImageMagic,
  sha256Hex,
  type ArtworkIndex,
  type ArtworkVariantName,
} from "./contract.js";
import { HEX64 } from "./parseHelpers.js";

const MIB = 2 ** 20;

export interface ArtworkSyncedEntry {
  group: string;
  variant: ArtworkVariantName;
  syncedAt: number;
  source?: "sync" | "import";
  objectCount?: number;
  totalBytes?: number;
}

export interface ArtworkSyncedFile {
  schema: "efdp-artwork/v1";
  generation: string;
  tag: string;
  entries: ArtworkSyncedEntry[];
}

export interface SyncedObjectDescriptor {
  sha256: string;
  mime: "image/webp" | "image/png";
  bytes: number;
}

function assertValidCasBytes(
  sha256: string,
  mime: "image/webp" | "image/png",
  bytes: Uint8Array,
): void {
  if (!HEX64.test(sha256)) throw new Error(`非法的对象摘要：${sha256}`);
  if (!hasValidImageMagic(bytes, mime)) {
    throw new Error(`对象 ${sha256} 未通过 ${mime} 魔数校验`);
  }
  if (sha256Hex(bytes) !== sha256) {
    throw new Error(`对象 ${sha256} 的内容摘要与预期不匹配`);
  }
}

async function hasValidExistingCas(
  target: string,
  sha256: string,
  mime: "image/webp" | "image/png",
  expectedLen?: number,
): Promise<boolean> {
  try {
    const existing = new Uint8Array(await readFile(target));
    if (expectedLen !== undefined && existing.length !== expectedLen) return false;
    return hasValidImageMagic(existing, mime) && sha256Hex(existing) === sha256;
  } catch {
    return false;
  }
}

/** Canonical relative key `<xx>/<sha256>.<webp|png>` under `objects/`. */
export const objectRelativeKey = (
  sha256: string,
  mime: "image/webp" | "image/png",
): string => `${sha256.slice(0, 2)}/${sha256}.${mime === "image/webp" ? "webp" : "png"}`;

/** Absolute path to a content-addressed object file under `<home>/objects/`. */
export const objectPathFor = (
  home: string,
  sha256: string,
  mime: "image/webp" | "image/png",
): string =>
  join(home, "objects", sha256.slice(0, 2), `${sha256}.${mime === "image/webp" ? "webp" : "png"}`);

/**
 * Validate that `objects/`, `objects/<xx>/`, and `objects/<xx>/<sha256>.<ext>`
 * contain no symlinks (rejects symlink escapes on every path component) and
 * return the validated absolute path.
 */
export async function assertSafeCasObjectPath(
  home: string,
  sha256: string,
  mime: "image/webp" | "image/png",
): Promise<string> {
  if (!HEX64.test(sha256)) throw new Error(`非法的对象摘要：${sha256}`);
  const shard = sha256.slice(0, 2);
  const ext = mime === "image/webp" ? "webp" : "png";
  const file = `${sha256}.${ext}`;
  const objectsRoot = join(home, "objects");
  const shardDir = join(objectsRoot, shard);
  const target = join(shardDir, file);
  await lstatNotSymlink(objectsRoot, "objects");
  await lstatNotSymlink(shardDir, `objects/${shard}`);
  await lstatNotSymlink(target, `objects/${shard}/${file}`);
  return target;
}

/** Verify digest and magic, then stage one CAS object under `<stagedDir>/<xx>/<sha256>.<ext>` outside `.lock`. */
export async function stageCasObject(
  stagedDir: string,
  sha256: string,
  mime: "image/webp" | "image/png",
  bytes: Uint8Array,
): Promise<string> {
  assertValidCasBytes(sha256, mime, bytes);
  const target = join(
    stagedDir,
    sha256.slice(0, 2),
    `${sha256}.${mime === "image/webp" ? "webp" : "png"}`,
  );
  await atomicWriteFile(
    join(stagedDir, `.${sha256}-${randomUUID()}.tmp`),
    target,
    bytes,
    false,
  );
  return target;
}

/** Commit all verified CAS objects from `stagedDir` into `<home>/objects/` (caller holds `.lock`). */
export async function commitStagedObjectsToCas(
  home: string,
  stagedDir: string,
): Promise<{ committed: number; reused: number }> {
  const objectsRoot = join(home, "objects");
  await assertNotSymlink(objectsRoot, "objects");
  await assertNotSymlink(stagedDir, "stagedDir");
  let shards: string[];
  try {
    shards = await readdir(stagedDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { committed: 0, reused: 0 };
    }
    throw err;
  }
  let committed = 0;
  let reused = 0;
  for (const shard of shards) {
    if (shard.startsWith(".") || !VALID_CAS_SHARD_RE.test(shard)) continue;
    const srcShardDir = join(stagedDir, shard);
    await assertNotSymlink(srcShardDir, shard);
    const dstShardDir = join(objectsRoot, shard);
    await assertNotSymlink(dstShardDir, `objects/${shard}`);
    await mkdir(dstShardDir, { recursive: true });
    for (const file of await readdir(srcShardDir)) {
      if (file.startsWith(".") || !VALID_CAS_FILE_RE.test(file) || !file.startsWith(shard)) {
        continue;
      }
      const srcPath = join(srcShardDir, file);
      const dstPath = join(dstShardDir, file);
      await assertNotSymlink(srcPath, `${shard}/${file}`);
      await assertNotSymlink(dstPath, `objects/${shard}/${file}`);
      const mime: "image/webp" | "image/png" = file.endsWith(".webp")
        ? "image/webp"
        : "image/png";
      if (await hasValidExistingCas(dstPath, file.slice(0, 64), mime)) {
        await withFsRetry(() => rm(srcPath, { force: true })).catch(() => undefined);
        reused++;
      } else {
        await withFsRetry(() => rename(srcPath, dstPath));
        committed++;
      }
    }
  }
  return { committed, reused };
}

/** Verify digest and magic, then atomically place an object in `objects/`, skipping valid duplicates. */
export async function writeCasObject(
  home: string,
  sha256: string,
  mime: "image/webp" | "image/png",
  bytes: Uint8Array,
  txDir: string,
): Promise<{ path: string; written: boolean }> {
  assertValidCasBytes(sha256, mime, bytes);
  const target = await assertSafeCasObjectPath(home, sha256, mime);
  if (await hasValidExistingCas(target, sha256, mime, bytes.length)) {
    return { path: target, written: false };
  }
  await atomicWriteFile(
    join(txDir, `${sha256}-${randomUUID()}.tmp`),
    target,
    bytes,
    false,
  );
  return { path: target, written: true };
}

/** Collect all unique synced object descriptors referenced by an installed generation. */
export function collectSyncedObjects(gen: {
  index: ArtworkIndex;
  synced: ArtworkSyncedFile;
}): Map<string, SyncedObjectDescriptor> {
  const scopes = new Set(gen.synced.entries.map((e) => `${e.group}:${e.variant}`));
  const unique = new Map<string, SyncedObjectDescriptor>();
  for (const art of gen.index.artworks) {
    for (const variantName of ARTWORK_VARIANTS) {
      if (!scopes.has(`${art.group}:${variantName}`)) continue;
      const v = art.variants[variantName];
      const key = objectRelativeKey(v.sha256, v.mime);
      if (!unique.has(key)) {
        unique.set(key, { sha256: v.sha256, mime: v.mime, bytes: v.bytes });
      }
    }
  }
  return unique;
}

/** Verify every CAS object required by `target` (`{ index, synced }`) exists and matches size (plus SHA-256 & magic when `deep`). */
export async function verifyRequiredCasObjects(
  home: string,
  target: { index: ArtworkIndex; synced: ArtworkSyncedFile },
  options: { deep?: boolean } = {},
): Promise<number> {
  if (target.synced.entries.length === 0) {
    throw new Error("synced.json.entries 不能为空，无法确认已同步对象集合");
  }
  const unique = collectSyncedObjects(target);
  if (unique.size === 0) {
    throw new Error("synced.json 未覆盖任何有效的图片对象，校验失败");
  }
  const deep = Boolean(options.deep);
  for (const obj of unique.values()) {
    const key = objectRelativeKey(obj.sha256, obj.mime);
    const path = await assertSafeCasObjectPath(home, obj.sha256, obj.mime);
    const info = await lstatNotSymlink(path, key);
    if (!info) throw new Error(`缺少已同步图片对象：${key}`);
    if (!info.isFile() || info.size !== obj.bytes) {
      throw new Error(
        `图片对象体积异常：${key}（期望 ${obj.bytes} 字节，实际 ${info.size} 字节）`,
      );
    }
    if (deep) {
      const data = new Uint8Array(await readFile(path));
      if (!hasValidImageMagic(data, obj.mime)) {
        throw new Error(`图片对象魔数校验失败：${key}`);
      }
      if (sha256Hex(data) !== obj.sha256) {
        throw new Error(`图片对象 SHA-256 校验失败：${key}`);
      }
    }
  }
  return unique.size;
}

/**
 * Estimate peak bytes required on `home`'s volume for ALL `objectsToStage`
 * (deduplicated by CAS key — never skipping based on unverified length-only
 * files on disk) + largest in-flight part + `ARTWORK_DISK_HEADROOM_BYTES` (128 MiB).
 */
export async function estimateSyncDiskNeed(
  _home: string,
  objectsToStage:
    | ReadonlyArray<SyncedObjectDescriptor>
    | ReadonlyMap<string, SyncedObjectDescriptor>,
  pendingPartSizes: ReadonlyArray<number>,
): Promise<number> {
  const list =
    objectsToStage instanceof Map ? objectsToStage.values() : objectsToStage;
  const seen = new Set<string>();
  let stageBytes = 0;
  for (const obj of list) {
    const key = objectRelativeKey(obj.sha256, obj.mime);
    if (seen.has(key)) continue;
    seen.add(key);
    stageBytes += obj.bytes;
  }
  const peakPartBytes = pendingPartSizes.reduce(
    (max, size) => (size > max ? size : max),
    0,
  );
  return stageBytes + peakPartBytes + ARTWORK_DISK_HEADROOM_BYTES;
}

/** Check available free bytes on `home`'s volume against `neededBytes`, mirroring `reading/`'s `statfs` guard. */
export async function checkArtworkDiskSpace(
  home: string,
  neededBytes: number,
  options: { freeBytes?: (path: string) => Promise<number> } = {},
): Promise<{ freeBytes: number; neededBytes: number }> {
  const free = await (options.freeBytes ?? diskFreeBytes)(home);
  if (free < neededBytes) {
    throw new Error(
      `磁盘空间不足：图片资产同步预计需要约 ${Math.ceil(neededBytes / MIB)} MiB，当前可用 ${Math.floor(free / MIB)} MiB`,
    );
  }
  return { freeBytes: free, neededBytes };
}

/** Scan valid non-symlink CAS object files under `<home>/objects/<xx>/<sha256>.<ext>` -> size in bytes. */
export async function scanPhysicalObjects(home: string): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const objectsRoot = join(home, "objects");
  const rootInfo = await lstatNotSymlink(objectsRoot, "objects");
  if (!rootInfo) return result;
  if (!rootInfo.isDirectory()) throw new Error("objects 不是目录");
  for (const shard of await readdir(objectsRoot)) {
    const shardDir = join(objectsRoot, shard);
    const shardInfo = await lstatNotSymlink(shardDir, `objects/${shard}`);
    if (!shardInfo?.isDirectory() || !VALID_CAS_SHARD_RE.test(shard)) continue;
    for (const file of await readdir(shardDir)) {
      const fileInfo = await lstatNotSymlink(
        join(shardDir, file),
        `objects/${shard}/${file}`,
      );
      if (fileInfo?.isFile() && VALID_CAS_FILE_RE.test(file) && file.startsWith(shard)) {
        result.set(`${shard}/${file}`, fileInfo.size);
      }
    }
  }
  return result;
}
