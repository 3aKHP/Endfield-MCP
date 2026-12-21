/**
 * Core on-disk artwork store primitives: layout, atomic `state.json`,
 * immutable generation loading, and metadata-aware pin / effective generation
 * resolution. Re-exported from `store.ts`.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "../store/fsRetry.js";
import {
  assertDistinctStorePaths,
  assertNotSymlink,
  assertStoreKind,
  lstatNotSymlink,
} from "../store/storeKind.js";
import {
  ARTWORK_SCHEMA,
  ARTWORK_VARIANTS,
  EXPECTED_GENERATION_RE,
} from "./constants.js";
import {
  ARTWORK_FILES,
  artworkTag,
  parseArtworkCoverage,
  parseArtworkIndex,
  parseArtworkManifest,
  sha256Hex,
  validateArtworkPackage,
  type ArtworkCoverage,
  type ArtworkIndex,
  type ArtworkManifest,
  type ArtworkVariantName,
} from "./contract.js";
import { HEX64, isRecord } from "./parseHelpers.js";
import type { ArtworkSyncedEntry, ArtworkSyncedFile } from "./storeObjects.js";

export const STORE_SUBDIRS = [
  "leases",
  "generations",
  "objects",
  "cache",
  "quarantine",
  "tmp",
] as const;

const VARIANT_SET = new Set<string>(ARTWORK_VARIANTS);
const TAG_GEN_DIR_RE =
  /^artwork-[A-Za-z0-9._-]+-r[1-9]\d*--[a-f0-9]{12}(?:-[a-f0-9]{6,16})?$/;
const HEX16_GEN_DIR_RE = /^[a-f0-9]{16}(?:-[a-z0-9]{6,16})?$/;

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

const isSafeSegment = (v: string): boolean =>
  v.length > 0 && v !== "." && v !== ".." && !v.includes("/") && !v.includes("\\");

/** Deterministic generation directory name `<tag>--<gen12>` (backward-compatible reader key). */
export function generationDirName(tag: string, generation: string): string {
  if (!isSafeSegment(tag)) throw new Error(`非法的图片发布标签：${tag}`);
  if (!/^[a-f0-9]{12,64}$/.test(generation)) {
    throw new Error(`非法的图片代际标识：${generation}`);
  }
  return `${tag}--${generation.slice(0, 12)}`;
}

/** Immutable generation directory name `<tag>--<gen12>-<8hex>` so same-generation updates never mutate active leased dirs in place. */
export const createImmutableGenerationDirName = (
  tag: string,
  generation: string,
): string => `${generationDirName(tag, generation)}-${randomBytes(4).toString("hex")}`;

/** Whether `name` matches an owned artwork generation directory format. */
export const isValidGenerationDirName = (name: string): boolean =>
  TAG_GEN_DIR_RE.test(name) || HEX16_GEN_DIR_RE.test(name) || HEX64.test(name);

/** Whether `dirName` matches the generation's canonical base name or an immutable revision of it. */
export function matchesGenerationDirName(
  dirName: string,
  tag: string,
  generation: string,
): boolean {
  const base = generationDirName(tag, generation);
  if (
    dirName === base ||
    (dirName.startsWith(`${base}-`) &&
      /^[a-f0-9]{6,16}$/.test(dirName.slice(base.length + 1)))
  ) {
    return true;
  }
  if (dirName === generation) return true;
  const hex16 = generation.slice(0, 16);
  return (
    dirName === hex16 ||
    (dirName.startsWith(`${hex16}-`) &&
      /^[a-z0-9]{6,16}$/.test(dirName.slice(hex16.length + 1)))
  );
}

/** Create the artwork store layout after checking store-kind, distinct paths, and symlink safety. */
export async function ensureArtworkStoreLayout(
  home: string,
  storyHome?: string,
): Promise<void> {
  if (storyHome) await assertDistinctStorePaths(storyHome, home);
  await assertStoreKind(home, "artwork", { create: true });
  for (const sub of STORE_SUBDIRS) {
    const dir = join(home, sub);
    await assertNotSymlink(dir, sub);
    await mkdir(dir, { recursive: true });
  }
}

function parseArtworkState(raw: unknown): ArtworkStoreState {
  if (!isRecord(raw) || raw.schema !== ARTWORK_SCHEMA) {
    throw new Error(`state.json 格式错误或 schema 非 ${ARTWORK_SCHEMA}`);
  }
  const optSeg = (key: string): string | null => {
    const val = raw[key];
    if (val === null) return null;
    if (typeof val !== "string" || !isSafeSegment(val)) {
      throw new Error(`state.json.${key} 必须是 null 或合法目录名`);
    }
    return val;
  };
  if (!isRecord(raw.subscriptions)) {
    throw new Error("state.json.subscriptions 必须是对象");
  }
  const { groups, includeOriginal } = raw.subscriptions;
  if (!Array.isArray(groups) || !groups.every((g) => typeof g === "string" && g.length > 0)) {
    throw new Error("state.json.subscriptions.groups 必须是字符串数组");
  }
  if (typeof includeOriginal !== "boolean") {
    throw new Error("state.json.subscriptions.includeOriginal 必须是布尔值");
  }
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

/** Read and validate `<home>/state.json`. Returns `null` when absent; throws on symlink, I/O error, or corrupt JSON. */
export async function readArtworkState(
  home: string,
): Promise<ArtworkStoreState | null> {
  const statePath = join(home, "state.json");
  await assertNotSymlink(statePath, "state.json");
  let text: string;
  try {
    text = await readFile(statePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new Error(
      `读取 state.json 失败：${err instanceof Error ? err.message : String(err)}`,
    );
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
export async function writeArtworkStateAtomic(
  home: string,
  state: ArtworkStoreState,
): Promise<void> {
  await assertNotSymlink(join(home, "state.json"), "state.json");
  const validated = parseArtworkState(state);
  await atomicWriteFile(
    join(home, `.state.json.${randomUUID()}.tmp`),
    join(home, "state.json"),
    `${JSON.stringify(validated, null, 2)}\n`,
    true,
  );
}

/** Create an isolated per-transaction staging directory `tmp/tx-<uuid>/`. */
export async function createTxDir(home: string): Promise<string> {
  const tmpRoot = join(home, "tmp");
  await assertNotSymlink(tmpRoot, "tmp");
  const txDir = join(tmpRoot, `tx-${randomUUID()}`);
  await mkdir(txDir, { recursive: true });
  return txDir;
}

function parseSyncedFile(raw: unknown): ArtworkSyncedFile {
  if (!isRecord(raw) || raw.schema !== ARTWORK_SCHEMA) {
    throw new Error("synced.json 格式或 schema 非法");
  }
  if (typeof raw.generation !== "string" || !HEX64.test(raw.generation)) {
    throw new Error("synced.json.generation 非法");
  }
  if (typeof raw.tag !== "string" || raw.tag.length === 0) {
    throw new Error("synced.json.tag 非法");
  }
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) {
    throw new Error("synced.json.entries 必须是非空数组");
  }
  const entries: ArtworkSyncedEntry[] = raw.entries.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.group !== "string" ||
      !item.group ||
      typeof item.variant !== "string" ||
      !VARIANT_SET.has(item.variant) ||
      typeof item.syncedAt !== "number" ||
      !Number.isFinite(item.syncedAt)
    ) {
      throw new Error("synced.json 包含非法条目");
    }
    return {
      group: item.group,
      variant: item.variant as ArtworkVariantName,
      syncedAt: item.syncedAt,
      ...(item.source === "sync" || item.source === "import"
        ? { source: item.source }
        : {}),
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
  try {
    raw = await readFile(syncedPath, "utf8");
  } catch (err) {
    throw new Error(
      `读取 synced.json 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("synced.json 不是合法的 JSON");
  }
  return parseSyncedFile(parsed);
}

/** Load and validate one installed generation directory, or return `null` if incomplete/invalid. */
export async function loadInstalledGeneration(
  home: string,
  dirName: string,
): Promise<InstalledArtworkGeneration | null> {
  if (!isSafeSegment(dirName)) return null;
  const genRoot = join(home, "generations");
  const dir = join(genRoot, dirName);
  try {
    await assertNotSymlink(genRoot, "generations");
    await assertNotSymlink(dir, dirName);
    for (const file of [
      ARTWORK_FILES.manifest,
      ARTWORK_FILES.index,
      ARTWORK_FILES.coverage,
      "synced.json",
    ]) {
      if (!(await lstatNotSymlink(join(dir, file), `${dirName}/${file}`))?.isFile()) {
        return null;
      }
    }
    const [mRaw, iRaw, cRaw, synced] = await Promise.all([
      readFile(join(dir, ARTWORK_FILES.manifest)),
      readFile(join(dir, ARTWORK_FILES.index)),
      readFile(join(dir, ARTWORK_FILES.coverage)),
      readSyncedManifest(dir),
    ]);
    const manifest = parseArtworkManifest(JSON.parse(mRaw.toString("utf8")));
    if (
      iRaw.length !== manifest.index.bytes ||
      sha256Hex(iRaw) !== manifest.index.sha256 ||
      cRaw.length !== manifest.coverage.bytes ||
      sha256Hex(cRaw) !== manifest.coverage.sha256
    ) {
      return null;
    }
    const index = parseArtworkIndex(JSON.parse(iRaw.toString("utf8")));
    const coverage = parseArtworkCoverage(JSON.parse(cRaw.toString("utf8")));
    validateArtworkPackage(manifest, index, coverage);
    const tag = artworkTag(manifest.versions.res, manifest.revision);
    if (
      synced.generation !== manifest.generation ||
      synced.tag !== tag ||
      !matchesGenerationDirName(dirName, tag, manifest.generation)
    ) {
      return null;
    }
    return {
      dirName,
      dir,
      tag,
      generation: manifest.generation,
      manifest,
      index,
      coverage,
      synced,
    };
  } catch {
    return null;
  }
}

/**
 * Metadata-aware resolution of installed generation directories matching `pin`.
 * Matches exact `dirName === pin`, exact `artworkTag(m.versions.res, m.revision) === pin`,
 * or (when `pin` is a 6..64 hex prefix) `m.generation.startsWith(pin.toLowerCase())`.
 * Supports both canonical tag-named and hex-named (e.g. `24e12f3a139329c6`) dirs.
 */
export async function resolvePinnedGenerationDirNames(
  home: string,
  pin: string | null,
  options: { strict?: boolean } = {},
): Promise<string[]> {
  if (!pin) return [];
  const strict = Boolean(options.strict);
  const genRoot = join(home, "generations");
  await assertNotSymlink(genRoot, "generations");
  let names: string[];
  try {
    names = await readdir(genRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  const hexPin = EXPECTED_GENERATION_RE.test(pin) ? pin.toLowerCase() : null;
  const matched: string[] = [];
  for (const dirName of names) {
    if (dirName.startsWith(".") || !isSafeSegment(dirName)) continue;
    const dirPath = join(genRoot, dirName);
    const dirInfo = await lstatNotSymlink(dirPath, `generations/${dirName}`);
    if (!dirInfo?.isDirectory()) continue;
    if (dirName === pin) {
      matched.push(dirName);
      continue;
    }
    const manifestPath = join(dirPath, ARTWORK_FILES.manifest);
    const mInfo = await lstatNotSymlink(
      manifestPath,
      `generations/${dirName}/${ARTWORK_FILES.manifest}`,
    );
    if (!mInfo?.isFile()) {
      if (strict) {
        throw new Error(
          `代际目录 ${dirName} 缺少有效的 ${ARTWORK_FILES.manifest}，无法确认其是否匹配固定代际 ${pin}`,
        );
      }
      continue;
    }
    try {
      const m = parseArtworkManifest(JSON.parse(await readFile(manifestPath, "utf8")));
      const mTag = artworkTag(m.versions.res, m.revision);
      if (strict && !matchesGenerationDirName(dirName, mTag, m.generation)) {
        throw new Error(
          `代际目录 ${dirName} 的清单标识（${mTag} / ${m.generation.slice(0, 12)}）与目录名不一致，无法安全确认固定代际 ${pin}`,
        );
      }
      if (mTag === pin) {
        matched.push(dirName);
      } else if (hexPin && m.generation.startsWith(hexPin)) {
        matched.push(dirName);
      }
    } catch (err) {
      if (strict) {
        throw new Error(
          `读取或解析代际目录 ${dirName} 的 ${ARTWORK_FILES.manifest} 失败（${err instanceof Error ? err.message : String(err)}），无法确认其是否匹配固定代际 ${pin}`,
        );
      }
      // Non-manifest or corrupt generation dir does not match metadata pin.
    }
  }
  return matched;
}

/** Backward-compatible alias for {@link resolvePinnedGenerationDirNames}. */
export const resolvePinnedDirNames = resolvePinnedGenerationDirNames;

/**
 * Resolve the effective generation directory name for read/verify/export ops.
 * When `envPin` is set, returns the matched pinned dirName (preferring
 * `state.current`, `state.previous`, then newest `syncedAt`, or `null` if not
 * installed); when `envPin` is `null`, returns `state?.current ?? null`.
 */
export async function resolveEffectiveGenerationDirName(
  home: string,
  state: ArtworkStoreState | null,
  envPin: string | null,
): Promise<string | null> {
  if (!envPin) return state?.current ?? null;
  const matched = await resolvePinnedGenerationDirNames(home, envPin);
  if (matched.length === 0) return null;
  if (state?.current && matched.includes(state.current)) return state.current;
  if (state?.previous && matched.includes(state.previous)) return state.previous;
  const scored: Array<{ dirName: string; syncedAt: number }> = [];
  for (const dirName of matched) {
    try {
      const synced = await readSyncedManifest(join(home, "generations", dirName));
      const syncedAt = synced.entries.reduce(
        (max, e) => (e.syncedAt > max ? e.syncedAt : max),
        0,
      );
      scored.push({ dirName, syncedAt });
    } catch {
      // Skip incomplete or unreadable directories when selecting by syncedAt.
    }
  }
  if (scored.length === 0) return null;
  scored.sort(
    (a, b) =>
      b.syncedAt - a.syncedAt ||
      (a.dirName < b.dirName ? 1 : a.dirName > b.dirName ? -1 : 0),
  );
  return scored[0]!.dirName;
}
