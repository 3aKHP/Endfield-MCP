/**
 * On-disk artwork asset store: layout, atomic `state.json`, CAS storage,
 * per-transaction staging & intent manifests, immutable generation dirs,
 * rollback, deep verification, disk-space checks, export, and disk accounting.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { atomicWriteFile, diskFreeBytes, withFsRetry } from "../store/fsRetry.js";
import {
  assertDistinctStorePaths, assertNotSymlink, assertStoreKind, lstatNotSymlink,
} from "../store/storeKind.js";
import {
  ARTWORK_FILES, ARTWORK_SCHEMA, ARTWORK_VARIANTS, artworkTag,
  hasValidImageMagic, parseArtworkCoverage, parseArtworkIndex, parseArtworkManifest,
  sha256Hex, validateArtworkPackage,
  type ArtworkCoverage, type ArtworkIndex, type ArtworkManifest, type ArtworkVariantName,
} from "./contract.js";
import {
  TX_INTENT_FILE, scanLiveArtworkLeases, writeTxIntent,
  type ArtworkTxIntent, type ArtworkTxIntentInput,
} from "./leases.js";
import { withArtworkLock } from "./lock.js";
import { HEX64, isRecord } from "./parseHelpers.js";

export { TX_INTENT_FILE, writeTxIntent, type ArtworkTxIntent, type ArtworkTxIntentInput };

export const STORE_SUBDIRS = ["leases", "generations", "objects", "cache", "quarantine", "tmp"] as const;
export const VALID_CAS_SHARD_RE = /^[a-f0-9]{2}$/;
export const VALID_CAS_FILE_RE = /^[a-f0-9]{64}\.(webp|png)$/;
export const VALID_CAS_KEY_RE = /^[a-f0-9]{2}\/[a-f0-9]{64}\.(webp|png)$/;

const VARIANT_SET = new Set<string>(ARTWORK_VARIANTS);
const TAG_GEN_DIR_RE = /^artwork-[A-Za-z0-9._-]+-r[1-9]\d*--[a-f0-9]{12}(?:-[a-f0-9]{6,16})?$/;
const HEX16_GEN_DIR_RE = /^[a-f0-9]{16}(?:-[a-z0-9]{6,16})?$/;
const ARTWORK_DISK_HEADROOM_BYTES = 64 * 2 ** 20;
const MIB = 2 ** 20;

export interface ArtworkSyncedEntry {
  group: string; variant: ArtworkVariantName; syncedAt: number;
  source?: "sync" | "import"; objectCount?: number; totalBytes?: number;
}
export interface ArtworkSyncedFile {
  schema: typeof ARTWORK_SCHEMA; generation: string; tag: string; entries: ArtworkSyncedEntry[];
}
export interface ArtworkSubscriptions { groups: string[]; includeOriginal: boolean; }
export interface ArtworkStoreState {
  schema: typeof ARTWORK_SCHEMA; current: string | null; previous: string | null;
  pin: string | null; subscriptions: ArtworkSubscriptions; updatedAt: number;
}
export interface InstalledArtworkGeneration {
  dirName: string; dir: string; tag: string; generation: string;
  manifest: ArtworkManifest; index: ArtworkIndex; coverage: ArtworkCoverage; synced: ArtworkSyncedFile;
}
export interface ArtworkDiskAccounting {
  protectedSyncBytes: number; rollbackAndLeaseBytes: number;
  evictableCacheBytes: number; totalObjectsBytes: number; activeLeaseCount: number;
}
export interface ArtworkVerifyResult {
  dirName: string; tag: string; generation: string; checkedObjects: number; deep: boolean;
}
export interface ArtworkExportResult {
  artworkId: string; variant: ArtworkVariantName; outPath: string;
  bytes: number; sha256: string; mime: "image/webp" | "image/png";
}
export interface SyncedObjectDescriptor { sha256: string; mime: "image/webp" | "image/png"; bytes: number; }

const isSafeSegment = (v: string): boolean =>
  v.length > 0 && v !== "." && v !== ".." && !v.includes("/") && !v.includes("\\");

function assertValidCasBytes(sha256: string, mime: "image/webp" | "image/png", bytes: Uint8Array): void {
  if (!HEX64.test(sha256)) throw new Error(`非法的对象摘要：${sha256}`);
  if (!hasValidImageMagic(bytes, mime)) throw new Error(`对象 ${sha256} 未通过 ${mime} 魔数校验`);
  if (sha256Hex(bytes) !== sha256) throw new Error(`对象 ${sha256} 的内容摘要与预期不匹配`);
}

async function hasValidExistingCas(target: string, sha256: string, mime: "image/webp" | "image/png", expectedLen?: number): Promise<boolean> {
  try {
    const existing = new Uint8Array(await readFile(target));
    if (expectedLen !== undefined && existing.length !== expectedLen) return false;
    return hasValidImageMagic(existing, mime) && sha256Hex(existing) === sha256;
  } catch {
    return false;
  }
}

/** Deterministic generation directory name `<tag>--<gen12>` (backward-compatible reader key). */
export function generationDirName(tag: string, generation: string): string {
  if (!isSafeSegment(tag)) throw new Error(`非法的图片发布标签：${tag}`);
  if (!/^[a-f0-9]{12,64}$/.test(generation)) throw new Error(`非法的图片代际标识：${generation}`);
  return `${tag}--${generation.slice(0, 12)}`;
}

/** Immutable generation directory name `<tag>--<gen12>-<8hex>` so same-generation updates never mutate active leased dirs in place. */
export const createImmutableGenerationDirName = (tag: string, generation: string): string =>
  `${generationDirName(tag, generation)}-${randomBytes(4).toString("hex")}`;

/** Whether `name` matches an owned artwork generation directory format. */
export const isValidGenerationDirName = (name: string): boolean =>
  TAG_GEN_DIR_RE.test(name) || HEX16_GEN_DIR_RE.test(name);

/** Whether `dirName` matches the generation's canonical base name or an immutable revision of it. */
export function matchesGenerationDirName(dirName: string, tag: string, generation: string): boolean {
  const base = generationDirName(tag, generation);
  if (dirName === base || (dirName.startsWith(`${base}-`) && /^[a-f0-9]{6,16}$/.test(dirName.slice(base.length + 1)))) return true;
  const hex16 = generation.slice(0, 16);
  return dirName === hex16 || (dirName.startsWith(`${hex16}-`) && /^[a-z0-9]{6,16}$/.test(dirName.slice(hex16.length + 1)));
}

/** Canonical relative key `<xx>/<sha256>.<webp|png>` under `objects/`. */
export const objectRelativeKey = (sha256: string, mime: "image/webp" | "image/png"): string =>
  `${sha256.slice(0, 2)}/${sha256}.${mime === "image/webp" ? "webp" : "png"}`;

/** Absolute path to a content-addressed object file under `<home>/objects/`. */
export const objectPathFor = (home: string, sha256: string, mime: "image/webp" | "image/png"): string =>
  join(home, "objects", sha256.slice(0, 2), `${sha256}.${mime === "image/webp" ? "webp" : "png"}`);

/** Create the artwork store layout after checking store-kind, distinct paths, and symlink safety. */
export async function ensureArtworkStoreLayout(home: string, storyHome?: string): Promise<void> {
  if (storyHome) await assertDistinctStorePaths(storyHome, home);
  await assertStoreKind(home, "artwork", { create: true });
  for (const sub of STORE_SUBDIRS) {
    const dir = join(home, sub);
    await assertNotSymlink(dir, sub);
    await mkdir(dir, { recursive: true });
  }
}

function parseArtworkState(raw: unknown): ArtworkStoreState {
  if (!isRecord(raw) || raw.schema !== ARTWORK_SCHEMA) throw new Error(`state.json 格式错误或 schema 非 ${ARTWORK_SCHEMA}`);
  const optSeg = (key: string): string | null => {
    const val = raw[key];
    if (val === null) return null;
    if (typeof val !== "string" || !isSafeSegment(val)) throw new Error(`state.json.${key} 必须是 null 或合法目录名`);
    return val;
  };
  if (!isRecord(raw.subscriptions)) throw new Error("state.json.subscriptions 必须是对象");
  const { groups, includeOriginal } = raw.subscriptions;
  if (!Array.isArray(groups) || !groups.every((g) => typeof g === "string" && g.length > 0)) throw new Error("state.json.subscriptions.groups 必须是字符串数组");
  if (typeof includeOriginal !== "boolean") throw new Error("state.json.subscriptions.includeOriginal 必须是布尔值");
  if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) throw new Error("state.json.updatedAt 必须是有效时间戳");
  return {
    schema: ARTWORK_SCHEMA, current: optSeg("current"), previous: optSeg("previous"), pin: optSeg("pin"),
    subscriptions: { groups: [...groups], includeOriginal }, updatedAt: raw.updatedAt,
  };
}

/** Read and validate `<home>/state.json`. Returns `null` when absent; throws on symlink, I/O error, or corrupt JSON. */
export async function readArtworkState(home: string): Promise<ArtworkStoreState | null> {
  const statePath = join(home, "state.json");
  await assertNotSymlink(statePath, "state.json");
  let text: string;
  try { text = await readFile(statePath, "utf8"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new Error(`读取 state.json 失败：${err instanceof Error ? err.message : String(err)}`);
  }
  try { return parseArtworkState(JSON.parse(text)); }
  catch (err) {
    throw err instanceof Error && err.message.startsWith("state.json") ? err : new Error("state.json 不是合法的 JSON");
  }
}

/** Atomically persist `<home>/state.json` via temp file, `fsync`, and retried rename. */
export async function writeArtworkStateAtomic(home: string, state: ArtworkStoreState): Promise<void> {
  await assertNotSymlink(join(home, "state.json"), "state.json");
  const validated = parseArtworkState(state);
  await atomicWriteFile(join(home, `.state.json.${randomUUID()}.tmp`), join(home, "state.json"), `${JSON.stringify(validated, null, 2)}\n`, true);
}

/** Create an isolated per-transaction staging directory `tmp/tx-<uuid>/`. */
export async function createTxDir(home: string): Promise<string> {
  const tmpRoot = join(home, "tmp");
  await assertNotSymlink(tmpRoot, "tmp");
  const txDir = join(tmpRoot, `tx-${randomUUID()}`);
  await mkdir(txDir, { recursive: true });
  return txDir;
}

/** Verify digest and magic, then stage one CAS object under `<stagedDir>/<xx>/<sha256>.<ext>` outside `.lock`. */
export async function stageCasObject(stagedDir: string, sha256: string, mime: "image/webp" | "image/png", bytes: Uint8Array): Promise<string> {
  assertValidCasBytes(sha256, mime, bytes);
  const target = join(stagedDir, sha256.slice(0, 2), `${sha256}.${mime === "image/webp" ? "webp" : "png"}`);
  await atomicWriteFile(join(stagedDir, `.${sha256}-${randomUUID()}.tmp`), target, bytes, false);
  return target;
}

/** Commit all verified CAS objects from `stagedDir` into `<home>/objects/` (caller holds `.lock`). */
export async function commitStagedObjectsToCas(home: string, stagedDir: string): Promise<{ committed: number; reused: number }> {
  const objectsRoot = join(home, "objects");
  await assertNotSymlink(objectsRoot, "objects");
  await assertNotSymlink(stagedDir, "stagedDir");
  let shards: string[];
  try { shards = await readdir(stagedDir); }
  catch (err) { if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { committed: 0, reused: 0 }; throw err; }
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
      if (file.startsWith(".") || !VALID_CAS_FILE_RE.test(file) || !file.startsWith(shard)) continue;
      const srcPath = join(srcShardDir, file);
      const dstPath = join(dstShardDir, file);
      await assertNotSymlink(srcPath, `${shard}/${file}`);
      await assertNotSymlink(dstPath, `objects/${shard}/${file}`);
      const mime: "image/webp" | "image/png" = file.endsWith(".webp") ? "image/webp" : "image/png";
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
  home: string, sha256: string, mime: "image/webp" | "image/png", bytes: Uint8Array, txDir: string,
): Promise<{ path: string; written: boolean }> {
  assertValidCasBytes(sha256, mime, bytes);
  const target = objectPathFor(home, sha256, mime);
  await assertNotSymlink(join(home, "objects"), "objects");
  await assertNotSymlink(join(home, "objects", sha256.slice(0, 2)), `objects/${sha256.slice(0, 2)}`);
  await assertNotSymlink(target, objectRelativeKey(sha256, mime));
  if (await hasValidExistingCas(target, sha256, mime, bytes.length)) return { path: target, written: false };
  await atomicWriteFile(join(txDir, `${sha256}-${randomUUID()}.tmp`), target, bytes, false);
  return { path: target, written: true };
}

function parseSyncedFile(raw: unknown): ArtworkSyncedFile {
  if (!isRecord(raw) || raw.schema !== ARTWORK_SCHEMA) throw new Error("synced.json 格式或 schema 非法");
  if (typeof raw.generation !== "string" || !HEX64.test(raw.generation)) throw new Error("synced.json.generation 非法");
  if (typeof raw.tag !== "string" || raw.tag.length === 0) throw new Error("synced.json.tag 非法");
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) throw new Error("synced.json.entries 必须是非空数组");
  const entries: ArtworkSyncedEntry[] = raw.entries.map((item) => {
    if (
      !isRecord(item) || typeof item.group !== "string" || !item.group ||
      typeof item.variant !== "string" || !VARIANT_SET.has(item.variant) ||
      typeof item.syncedAt !== "number" || !Number.isFinite(item.syncedAt)
    ) throw new Error("synced.json 包含非法条目");
    return {
      group: item.group, variant: item.variant as ArtworkVariantName, syncedAt: item.syncedAt,
      ...(item.source === "sync" || item.source === "import" ? { source: item.source } : {}),
      ...(typeof item.objectCount === "number" ? { objectCount: item.objectCount } : {}),
      ...(typeof item.totalBytes === "number" ? { totalBytes: item.totalBytes } : {}),
    };
  });
  return { schema: ARTWORK_SCHEMA, generation: raw.generation, tag: raw.tag, entries };
}

/** Read and validate `<genDir>/synced.json`; rejects missing, corrupt, symlinked, or empty `entries`. */
export async function readSyncedManifest(genDir: string): Promise<ArtworkSyncedFile> {
  const syncedPath = join(genDir, "synced.json");
  await assertNotSymlink(syncedPath, "synced.json");
  let raw: string;
  try { raw = await readFile(syncedPath, "utf8"); }
  catch (err) { throw new Error(`读取 synced.json 失败：${err instanceof Error ? err.message : String(err)}`); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("synced.json 不是合法的 JSON"); }
  return parseSyncedFile(parsed);
}

/** Load and validate one installed generation directory, or return `null` if incomplete/invalid. */
export async function loadInstalledGeneration(home: string, dirName: string): Promise<InstalledArtworkGeneration | null> {
  if (!isSafeSegment(dirName)) return null;
  const genRoot = join(home, "generations");
  const dir = join(genRoot, dirName);
  try {
    await assertNotSymlink(genRoot, "generations");
    await assertNotSymlink(dir, dirName);
    for (const file of [ARTWORK_FILES.manifest, ARTWORK_FILES.index, ARTWORK_FILES.coverage, "synced.json"]) {
      if (!(await lstatNotSymlink(join(dir, file), `${dirName}/${file}`))?.isFile()) return null;
    }
    const [mRaw, iRaw, cRaw, synced] = await Promise.all([
      readFile(join(dir, ARTWORK_FILES.manifest)), readFile(join(dir, ARTWORK_FILES.index)),
      readFile(join(dir, ARTWORK_FILES.coverage)), readSyncedManifest(dir),
    ]);
    const manifest = parseArtworkManifest(JSON.parse(mRaw.toString("utf8")));
    if (
      iRaw.length !== manifest.index.bytes || sha256Hex(iRaw) !== manifest.index.sha256 ||
      cRaw.length !== manifest.coverage.bytes || sha256Hex(cRaw) !== manifest.coverage.sha256
    ) return null;
    const index = parseArtworkIndex(JSON.parse(iRaw.toString("utf8")));
    const coverage = parseArtworkCoverage(JSON.parse(cRaw.toString("utf8")));
    validateArtworkPackage(manifest, index, coverage);
    const tag = artworkTag(manifest.versions.res, manifest.revision);
    if (synced.generation !== manifest.generation || synced.tag !== tag || !matchesGenerationDirName(dirName, tag, manifest.generation)) return null;
    return { dirName, dir, tag, generation: manifest.generation, manifest, index, coverage, synced };
  } catch { return null; }
}

/** Collect all unique synced object descriptors referenced by an installed generation. */
export function collectSyncedObjects(gen: Pick<InstalledArtworkGeneration, "index" | "synced">): Map<string, SyncedObjectDescriptor> {
  const scopes = new Set(gen.synced.entries.map((e) => `${e.group}:${e.variant}`));
  const unique = new Map<string, SyncedObjectDescriptor>();
  for (const art of gen.index.artworks) {
    for (const variantName of ARTWORK_VARIANTS) {
      if (!scopes.has(`${art.group}:${variantName}`)) continue;
      const v = art.variants[variantName];
      const key = objectRelativeKey(v.sha256, v.mime);
      if (!unique.has(key)) unique.set(key, { sha256: v.sha256, mime: v.mime, bytes: v.bytes });
    }
  }
  return unique;
}

/** Resolve installed generation dir names matching a pin tag or full dirName. Propagates non-ENOENT read errors. */
export async function resolvePinnedDirNames(home: string, pin: string | null): Promise<string[]> {
  if (!pin) return [];
  const genRoot = join(home, "generations");
  await assertNotSymlink(genRoot, "generations");
  let names: string[];
  try { names = await readdir(genRoot); }
  catch (err) { if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return []; throw err; }
  return names.filter((d) => !d.startsWith(".") && (d === pin || d.startsWith(`${pin}--`)));
}

/** Verify every CAS object required by `target` (`{ index, synced }`) exists and matches size (plus SHA-256 & magic when `deep`). */
export async function verifyRequiredCasObjects(
  home: string, target: Pick<InstalledArtworkGeneration, "index" | "synced">, options: { deep?: boolean } = {},
): Promise<number> {
  if (target.synced.entries.length === 0) throw new Error("synced.json.entries 不能为空，无法确认已同步对象集合");
  const unique = collectSyncedObjects(target);
  if (unique.size === 0) throw new Error("synced.json 未覆盖任何有效的图片对象，校验失败");
  const objectsRoot = join(home, "objects");
  await assertNotSymlink(objectsRoot, "objects");
  const deep = Boolean(options.deep);
  for (const obj of unique.values()) {
    const key = objectRelativeKey(obj.sha256, obj.mime);
    const path = objectPathFor(home, obj.sha256, obj.mime);
    await assertNotSymlink(join(objectsRoot, obj.sha256.slice(0, 2)), `objects/${obj.sha256.slice(0, 2)}`);
    const info = await lstatNotSymlink(path, key);
    if (!info) throw new Error(`缺少已同步图片对象：${key}`);
    if (!info.isFile() || info.size !== obj.bytes) {
      throw new Error(`图片对象体积异常：${key}（期望 ${obj.bytes} 字节，实际 ${info.size} 字节）`);
    }
    if (deep) {
      const data = new Uint8Array(await readFile(path));
      if (!hasValidImageMagic(data, obj.mime)) throw new Error(`图片对象魔数校验失败：${key}`);
      if (sha256Hex(data) !== obj.sha256) throw new Error(`图片对象 SHA-256 校验失败：${key}`);
    }
  }
  return unique.size;
}

/** Verify all synced CAS objects of an installed generation. */
export const verifySyncedObjects = (home: string, gen: InstalledArtworkGeneration, deep: boolean): Promise<number> =>
  verifyRequiredCasObjects(home, gen, { deep });

/** Estimate peak bytes required on `home`'s volume for missing CAS objects + largest in-flight part + headroom. */
export async function estimateSyncDiskNeed(
  home: string,
  requiredObjects: ReadonlyArray<SyncedObjectDescriptor> | ReadonlyMap<string, SyncedObjectDescriptor>,
  partSizes: ReadonlyArray<number>,
): Promise<number> {
  const list = requiredObjects instanceof Map ? requiredObjects.values() : requiredObjects;
  const seen = new Set<string>();
  let missingBytes = 0;
  for (const obj of list) {
    const key = objectRelativeKey(obj.sha256, obj.mime);
    if (seen.has(key)) continue;
    seen.add(key);
    const info = await stat(objectPathFor(home, obj.sha256, obj.mime)).catch(() => null);
    if (!info?.isFile() || info.size !== obj.bytes) missingBytes += obj.bytes;
  }
  const peakPartBytes = partSizes.reduce((max, size) => (size > max ? size : max), 0);
  return missingBytes + peakPartBytes + ARTWORK_DISK_HEADROOM_BYTES;
}

/** Check available free bytes on `home`'s volume against `neededBytes`, mirroring `reading/`'s `statfs` guard. */
export async function checkArtworkDiskSpace(
  home: string, neededBytes: number, options: { freeBytes?: (path: string) => Promise<number> } = {},
): Promise<{ freeBytes: number; neededBytes: number }> {
  const free = await (options.freeBytes ?? diskFreeBytes)(home);
  if (free < neededBytes) {
    throw new Error(`磁盘空间不足：图片资产同步预计需要约 ${Math.ceil(neededBytes / MIB)} MiB，当前可用 ${Math.floor(free / MIB)} MiB`);
  }
  return { freeBytes: free, neededBytes };
}

async function requireCurrentGeneration(home: string, verb: string): Promise<InstalledArtworkGeneration> {
  await assertStoreKind(home, "artwork", { create: false, requireExisting: true });
  const state = await readArtworkState(home);
  if (!state?.current) throw new Error(`当前没有已激活的图片资产代际，无法${verb}`);
  const gen = await loadInstalledGeneration(home, state.current);
  if (!gen) throw new Error(`当前图片资产代际 ${state.current} 不完整或校验失败，无法${verb}`);
  return gen;
}

/** Swap `current` back to `previous` atomically under `.lock` after full deep SHA-256 + magic verification. */
export async function rollbackArtworkStore(home: string, options: { storyHome?: string } = {}): Promise<ArtworkStoreState> {
  if (options.storyHome) await assertDistinctStorePaths(options.storyHome, home);
  await assertStoreKind(home, "artwork", { create: false, requireExisting: true });
  return withArtworkLock(home, async () => {
    const state = await readArtworkState(home);
    if (!state?.previous) throw new Error("没有可回退的上一代图片资产（state.previous 为空）");
    const prev = await loadInstalledGeneration(home, state.previous);
    if (!prev) throw new Error(`上一代图片资产 ${state.previous} 不完整或校验失败，无法回退`);
    await verifySyncedObjects(home, prev, true);
    const next: ArtworkStoreState = { ...state, current: state.previous, previous: state.current, updatedAt: Date.now() };
    await writeArtworkStateAtomic(home, next);
    return next;
  });
}

/** Verify current generation invariants and synced objects (optionally recomputing SHA-256 & magic). */
export async function verifyArtworkStore(home: string, options: { deep?: boolean } = {}): Promise<ArtworkVerifyResult> {
  const gen = await requireCurrentGeneration(home, "校验");
  const deep = Boolean(options.deep);
  const checkedObjects = await verifySyncedObjects(home, gen, deep);
  return { dirName: gen.dirName, tag: gen.tag, generation: gen.generation, checkedObjects, deep };
}

/** Verify an artwork object from the current generation and export it atomically to `outPath`. */
export async function exportArtworkFromStore(
  home: string, artworkId: string, outPath: string, variant: ArtworkVariantName = "original",
): Promise<ArtworkExportResult> {
  const gen = await requireCurrentGeneration(home, "导出");
  const art = gen.index.artworks.find((a) => a.id === artworkId);
  if (!art) throw new Error(`当前代际中未找到作品「${artworkId}」`);
  const meta = art.variants[variant];
  const objPath = objectPathFor(home, meta.sha256, meta.mime);
  await assertNotSymlink(objPath, objectRelativeKey(meta.sha256, meta.mime));
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(await readFile(objPath)); }
  catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") throw new Error(`作品「${artworkId}」的 ${variant} 档尚未同步到本地对象仓`);
    throw err;
  }
  if (bytes.length !== meta.bytes || !hasValidImageMagic(bytes, meta.mime) || sha256Hex(bytes) !== meta.sha256) {
    throw new Error(`作品「${artworkId}」的 ${variant} 档本地对象完整性校验失败`);
  }
  const resolvedOut = resolve(outPath);
  await atomicWriteFile(`${resolvedOut}.${randomUUID()}.tmp`, resolvedOut, bytes, false);
  return { artworkId, variant, outPath: resolvedOut, bytes: bytes.length, sha256: meta.sha256, mime: meta.mime };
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
      const fileInfo = await lstatNotSymlink(join(shardDir, file), `objects/${shard}/${file}`);
      if (fileInfo?.isFile() && VALID_CAS_FILE_RE.test(file) && file.startsWith(shard)) result.set(`${shard}/${file}`, fileInfo.size);
    }
  }
  return result;
}

/** Compute 4-bucket disk accounting and active lease count without mutating disk. */
export async function measureArtworkDiskUsage(home: string): Promise<ArtworkDiskAccounting> {
  const physical = await scanPhysicalObjects(home);
  const state = await readArtworkState(home).catch(() => null);
  const leases = await scanLiveArtworkLeases(home, { pruneStale: false });
  const currentGen = state?.current ? await loadInstalledGeneration(home, state.current) : null;
  const currentKeys = currentGen ? new Set(collectSyncedObjects(currentGen).keys()) : new Set<string>();
  const secondaryDirs = new Set<string>([
    ...(state?.previous ? [state.previous] : []),
    ...(await resolvePinnedDirNames(home, state?.pin ?? null)),
    ...leases.active.map((l) => l.generationDir),
  ]);
  if (state?.current) secondaryDirs.delete(state.current);
  const secondaryKeys = new Set<string>();
  for (const dirName of secondaryDirs) {
    const gen = await loadInstalledGeneration(home, dirName);
    if (gen) for (const key of collectSyncedObjects(gen).keys()) if (!currentKeys.has(key)) secondaryKeys.add(key);
  }
  let protectedSyncBytes = 0, rollbackAndLeaseBytes = 0, evictableCacheBytes = 0, totalObjectsBytes = 0;
  for (const [key, size] of physical) {
    totalObjectsBytes += size;
    if (currentKeys.has(key)) protectedSyncBytes += size;
    else if (secondaryKeys.has(key)) rollbackAndLeaseBytes += size;
    else evictableCacheBytes += size;
  }
  return { protectedSyncBytes, rollbackAndLeaseBytes, evictableCacheBytes, totalObjectsBytes, activeLeaseCount: leases.active.length };
}
