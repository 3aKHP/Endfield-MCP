/**
 * On-disk artwork asset store: layout, atomic `state.json`, content-addressed
 * object storage (`objects/<xx>/<sha256>.<ext>`), per-transaction staging dirs,
 * generation loading, rollback, deep integrity verification, local export, and
 * 4-bucket disk accounting.
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { withFsRetry } from "../reading/fsRetry.js";
import {
  ARTWORK_FILES, ARTWORK_SCHEMA, ARTWORK_VARIANTS, artworkTag,
  hasValidImageMagic, parseArtworkCoverage, parseArtworkIndex, parseArtworkManifest,
  sha256Hex, validateArtworkPackage,
  type ArtworkCoverage, type ArtworkIndex, type ArtworkManifest, type ArtworkVariantName,
} from "./contract.js";
import { scanLiveArtworkLeases } from "./leases.js";
import { withArtworkLock } from "./lock.js";
import { HEX64, isRecord } from "./parseHelpers.js";
import { assertDistinctStorePaths, assertStoreKind } from "./storeKind.js";

const STORE_SUBDIRS = ["leases", "generations", "objects", "cache", "quarantine", "tmp"] as const;
const VARIANT_SET = new Set<string>(ARTWORK_VARIANTS);

export interface ArtworkSyncedEntry {
  group: string;
  variant: ArtworkVariantName;
  syncedAt: number;
  source?: "sync" | "import";
  objectCount?: number;
  totalBytes?: number;
}
export interface ArtworkSyncedFile {
  schema: typeof ARTWORK_SCHEMA;
  generation: string;
  tag: string;
  entries: ArtworkSyncedEntry[];
}
export interface ArtworkSubscriptions {
  groups: string[];
  includeOriginal: boolean;
}
export interface ArtworkStoreState {
  schema: typeof ARTWORK_SCHEMA;
  current: string | null;
  previous: string | null;
  pin: string | null;
  subscriptions: ArtworkSubscriptions;
  updatedAt: number;
}
export interface InstalledArtworkGeneration {
  dirName: string;
  dir: string;
  tag: string;
  generation: string;
  manifest: ArtworkManifest;
  index: ArtworkIndex;
  coverage: ArtworkCoverage;
  synced: ArtworkSyncedFile;
}
export interface ArtworkDiskAccounting {
  protectedSyncBytes: number;
  rollbackAndLeaseBytes: number;
  evictableCacheBytes: number;
  totalObjectsBytes: number;
  activeLeaseCount: number;
}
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
  outPath: string;
  bytes: number;
  sha256: string;
  mime: "image/webp" | "image/png";
}
export interface SyncedObjectDescriptor {
  sha256: string;
  mime: "image/webp" | "image/png";
  bytes: number;
}

const isSafeSegment = (v: string): boolean =>
  v.length > 0 && v !== "." && v !== ".." && !v.includes("/") && !v.includes("\\");

async function atomicWrite(
  tmpPath: string,
  targetPath: string,
  data: string | Uint8Array,
  syncToDisk: boolean,
): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    if (syncToDisk) {
      fh = await open(tmpPath, "wx");
      await fh.writeFile(data, typeof data === "string" ? "utf8" : undefined);
      await fh.sync();
      await fh.close();
      fh = null;
    } else {
      await writeFile(tmpPath, data);
    }
    await withFsRetry(() => rename(tmpPath, targetPath));
  } catch (err) {
    if (fh) await fh.close().catch(() => undefined);
    await withFsRetry(() => rm(tmpPath, { force: true })).catch(() => undefined);
    throw err;
  }
}

/** Deterministic generation directory name `<tag>--<gen12>`. */
export function generationDirName(tag: string, generation: string): string {
  if (!isSafeSegment(tag)) throw new Error(`非法的图片发布标签：${tag}`);
  if (!/^[a-f0-9]{12,64}$/.test(generation)) throw new Error(`非法的图片代际标识：${generation}`);
  return `${tag}--${generation.slice(0, 12)}`;
}

/** Canonical relative key `<xx>/<sha256>.<webp|png>` under `objects/`. */
export function objectRelativeKey(sha256: string, mime: "image/webp" | "image/png"): string {
  return `${sha256.slice(0, 2)}/${sha256}.${mime === "image/webp" ? "webp" : "png"}`;
}

/** Absolute path to a content-addressed object file under `<home>/objects/`. */
export function objectPathFor(home: string, sha256: string, mime: "image/webp" | "image/png"): string {
  return join(home, "objects", sha256.slice(0, 2), `${sha256}.${mime === "image/webp" ? "webp" : "png"}`);
}

/** Create the artwork store layout after checking store-kind and path distinctness. */
export async function ensureArtworkStoreLayout(home: string, storyHome?: string): Promise<void> {
  if (storyHome) await assertDistinctStorePaths(storyHome, home);
  await assertStoreKind(home, "artwork", { create: true });
  for (const sub of STORE_SUBDIRS) await mkdir(join(home, sub), { recursive: true });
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
  if (!Array.isArray(groups) || !groups.every((g) => typeof g === "string" && g.length > 0)) {
    throw new Error("state.json.subscriptions.groups 必须是字符串数组");
  }
  if (typeof includeOriginal !== "boolean") throw new Error("state.json.subscriptions.includeOriginal 必须是布尔值");
  if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) {
    throw new Error("state.json.updatedAt 必须是有效时间戳");
  }
  return {
    schema: ARTWORK_SCHEMA,
    current: optSeg("current"),
    previous: optSeg("previous"),
    pin: optSeg("pin"),
    subscriptions: { groups: [...groups], includeOriginal },
    updatedAt: raw.updatedAt,
  };
}

/** Read and validate `<home>/state.json`. Returns `null` when absent; throws if corrupt. */
export async function readArtworkState(home: string): Promise<ArtworkStoreState | null> {
  let text: string;
  try {
    text = await readFile(join(home, "state.json"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new Error(`读取 state.json 失败：${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return parseArtworkState(JSON.parse(text));
  } catch (err) {
    throw err instanceof Error && err.message.startsWith("state.json")
      ? err
      : new Error("state.json 不是合法的 JSON");
  }
}

/** Atomically persist `<home>/state.json` via temp file, `fsync`, and retried rename. */
export async function writeArtworkStateAtomic(home: string, state: ArtworkStoreState): Promise<void> {
  const validated = parseArtworkState(state);
  const tmp = join(home, `.state.json.${randomUUID()}.tmp`);
  await atomicWrite(tmp, join(home, "state.json"), `${JSON.stringify(validated, null, 2)}\n`, true);
}

/** Create an isolated per-transaction staging directory `tmp/tx-<uuid>/`. */
export async function createTxDir(home: string): Promise<string> {
  const txDir = join(home, "tmp", `tx-${randomUUID()}`);
  await mkdir(txDir, { recursive: true });
  return txDir;
}

/** Verify digest and magic, then atomically place an object in `objects/`, skipping valid duplicates. */
export async function writeCasObject(
  home: string,
  sha256: string,
  mime: "image/webp" | "image/png",
  bytes: Uint8Array,
  txDir: string,
): Promise<{ path: string; written: boolean }> {
  if (!HEX64.test(sha256)) throw new Error(`非法的对象摘要：${sha256}`);
  if (!hasValidImageMagic(bytes, mime)) throw new Error(`对象 ${sha256} 未通过 ${mime} 魔数校验`);
  if (sha256Hex(bytes) !== sha256) throw new Error(`对象 ${sha256} 的内容摘要与预期不匹配`);

  const target = objectPathFor(home, sha256, mime);
  try {
    const existing = new Uint8Array(await readFile(target));
    if (existing.length === bytes.length && hasValidImageMagic(existing, mime) && sha256Hex(existing) === sha256) {
      return { path: target, written: false };
    }
  } catch {
    // Missing or corrupt target will be replaced atomically below.
  }

  await atomicWrite(join(txDir, `${sha256}-${randomUUID()}.tmp`), target, bytes, false);
  return { path: target, written: true };
}

function parseSyncedFile(raw: unknown): ArtworkSyncedFile {
  if (!isRecord(raw) || raw.schema !== ARTWORK_SCHEMA) throw new Error("synced.json 格式或 schema 非法");
  if (typeof raw.generation !== "string" || !HEX64.test(raw.generation)) throw new Error("synced.json.generation 非法");
  if (typeof raw.tag !== "string" || raw.tag.length === 0) throw new Error("synced.json.tag 非法");
  if (!Array.isArray(raw.entries)) throw new Error("synced.json.entries 必须是数组");
  const entries: ArtworkSyncedEntry[] = raw.entries.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.group !== "string" || !item.group ||
      typeof item.variant !== "string" || !VARIANT_SET.has(item.variant) ||
      typeof item.syncedAt !== "number" || !Number.isFinite(item.syncedAt)
    ) {
      throw new Error("synced.json 包含非法条目");
    }
    return {
      group: item.group,
      variant: item.variant as ArtworkVariantName,
      syncedAt: item.syncedAt,
      ...(item.source === "sync" || item.source === "import" ? { source: item.source } : {}),
      ...(typeof item.objectCount === "number" ? { objectCount: item.objectCount } : {}),
      ...(typeof item.totalBytes === "number" ? { totalBytes: item.totalBytes } : {}),
    };
  });
  return { schema: ARTWORK_SCHEMA, generation: raw.generation, tag: raw.tag, entries };
}

/** Load and validate one installed generation directory, or return `null` if incomplete/invalid. */
export async function loadInstalledGeneration(
  home: string,
  dirName: string,
): Promise<InstalledArtworkGeneration | null> {
  if (!isSafeSegment(dirName)) return null;
  const dir = join(home, "generations", dirName);
  try {
    const [mRaw, iRaw, cRaw, sRaw] = await Promise.all([
      readFile(join(dir, ARTWORK_FILES.manifest)),
      readFile(join(dir, ARTWORK_FILES.index)),
      readFile(join(dir, ARTWORK_FILES.coverage)),
      readFile(join(dir, "synced.json")),
    ]);
    const manifest = parseArtworkManifest(JSON.parse(mRaw.toString("utf8")));
    if (
      iRaw.length !== manifest.index.bytes || sha256Hex(iRaw) !== manifest.index.sha256 ||
      cRaw.length !== manifest.coverage.bytes || sha256Hex(cRaw) !== manifest.coverage.sha256
    ) {
      return null;
    }
    const index = parseArtworkIndex(JSON.parse(iRaw.toString("utf8")));
    const coverage = parseArtworkCoverage(JSON.parse(cRaw.toString("utf8")));
    validateArtworkPackage(manifest, index, coverage);
    const synced = parseSyncedFile(JSON.parse(sRaw.toString("utf8")));
    const tag = artworkTag(manifest.versions.res, manifest.revision);
    if (synced.generation !== manifest.generation || synced.tag !== tag || generationDirName(tag, manifest.generation) !== dirName) {
      return null;
    }
    return { dirName, dir, tag, generation: manifest.generation, manifest, index, coverage, synced };
  } catch {
    return null;
  }
}

/** Collect all unique synced object descriptors referenced by an installed generation. */
export function collectSyncedObjects(gen: InstalledArtworkGeneration): Map<string, SyncedObjectDescriptor> {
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

/** Resolve installed generation dir names matching a pin tag or full dirName. */
export async function resolvePinnedDirNames(home: string, pin: string | null): Promise<string[]> {
  if (!pin) return [];
  const names = await readdir(join(home, "generations")).catch(() => [] as string[]);
  return names.filter((d) => d === pin || d.startsWith(`${pin}--`));
}

async function verifySyncedObjects(home: string, gen: InstalledArtworkGeneration, deep: boolean): Promise<number> {
  const unique = collectSyncedObjects(gen);
  for (const obj of unique.values()) {
    const key = objectRelativeKey(obj.sha256, obj.mime);
    const path = objectPathFor(home, obj.sha256, obj.mime);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(path);
    } catch {
      throw new Error(`缺少已同步图片对象：${key}`);
    }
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

async function requireCurrentGeneration(home: string, verb: string): Promise<InstalledArtworkGeneration> {
  await assertStoreKind(home, "artwork", { create: false });
  const state = await readArtworkState(home);
  if (!state?.current) throw new Error(`当前没有已激活的图片资产代际，无法${verb}`);
  const gen = await loadInstalledGeneration(home, state.current);
  if (!gen) throw new Error(`当前图片资产代际 ${state.current} 不完整或校验失败，无法${verb}`);
  return gen;
}

/** Swap `current` back to `previous` atomically under the single-writer lock. */
export async function rollbackArtworkStore(home: string): Promise<ArtworkStoreState> {
  await assertStoreKind(home, "artwork", { create: false });
  return withArtworkLock(home, async () => {
    const state = await readArtworkState(home);
    if (!state?.previous) throw new Error("没有可回退的上一代图片资产（state.previous 为空）");
    const prev = await loadInstalledGeneration(home, state.previous);
    if (!prev) throw new Error(`上一代图片资产 ${state.previous} 不完整或校验失败，无法回退`);
    await verifySyncedObjects(home, prev, false);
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
  home: string,
  artworkId: string,
  outPath: string,
  variant: ArtworkVariantName = "original",
): Promise<ArtworkExportResult> {
  const gen = await requireCurrentGeneration(home, "导出");
  const art = gen.index.artworks.find((a) => a.id === artworkId);
  if (!art) throw new Error(`当前代际中未找到作品「${artworkId}」`);
  const meta = art.variants[variant];
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(objectPathFor(home, meta.sha256, meta.mime)));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`作品「${artworkId}」的 ${variant} 档尚未同步到本地对象仓`);
    }
    throw err;
  }
  if (bytes.length !== meta.bytes || !hasValidImageMagic(bytes, meta.mime) || sha256Hex(bytes) !== meta.sha256) {
    throw new Error(`作品「${artworkId}」的 ${variant} 档本地对象完整性校验失败`);
  }
  const resolvedOut = resolve(outPath);
  await atomicWrite(`${resolvedOut}.${randomUUID()}.tmp`, resolvedOut, bytes, false);
  return { artworkId, variant, outPath: resolvedOut, bytes: bytes.length, sha256: meta.sha256, mime: meta.mime };
}

/** Scan all physical object files under `<home>/objects/<xx>/<file>` -> size in bytes. */
export async function scanPhysicalObjects(home: string): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const objectsRoot = join(home, "objects");
  for (const shard of await readdir(objectsRoot).catch(() => [] as string[])) {
    const shardDir = join(objectsRoot, shard);
    for (const file of await readdir(shardDir).catch(() => [] as string[])) {
      const info = await stat(join(shardDir, file)).catch(() => null);
      if (info?.isFile()) result.set(`${shard}/${file}`, info.size);
    }
  }
  return result;
}

/** Compute 4-bucket disk accounting and active lease count. */
export async function measureArtworkDiskUsage(home: string): Promise<ArtworkDiskAccounting> {
  const physical = await scanPhysicalObjects(home);
  let totalObjectsBytes = 0;
  for (const size of physical.values()) totalObjectsBytes += size;

  const state = await readArtworkState(home).catch(() => null);
  const leases = await scanLiveArtworkLeases(home);
  const currentGen = state?.current ? await loadInstalledGeneration(home, state.current) : null;
  const currentKeys = currentGen ? new Set(collectSyncedObjects(currentGen).keys()) : new Set<string>();

  const secondaryDirs = new Set<string>();
  if (state?.previous && state.previous !== state.current) secondaryDirs.add(state.previous);
  for (const pinned of await resolvePinnedDirNames(home, state?.pin ?? null)) {
    if (pinned !== state?.current) secondaryDirs.add(pinned);
  }
  for (const lease of leases.active) {
    if (lease.generationDir !== state?.current) secondaryDirs.add(lease.generationDir);
  }
  const secondaryKeys = new Set<string>();
  for (const dirName of secondaryDirs) {
    const gen = await loadInstalledGeneration(home, dirName);
    if (!gen) continue;
    for (const key of collectSyncedObjects(gen).keys()) {
      if (!currentKeys.has(key)) secondaryKeys.add(key);
    }
  }

  let protectedSyncBytes = 0;
  let rollbackAndLeaseBytes = 0;
  let evictableCacheBytes = 0;
  for (const [key, size] of physical) {
    if (currentKeys.has(key)) protectedSyncBytes += size;
    else if (secondaryKeys.has(key)) rollbackAndLeaseBytes += size;
    else evictableCacheBytes += size;
  }
  return { protectedSyncBytes, rollbackAndLeaseBytes, evictableCacheBytes, totalObjectsBytes, activeLeaseCount: leases.active.length };
}
