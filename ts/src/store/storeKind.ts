/**
 * Store-kind isolation, symlink safety, and path-distinctness guards.
 *
 * Lives in the neutral `store/` layer so `reading/` and `artwork/` share
 * isolation rules without introducing any cross-module dependency cycle.
 */

import { lstatSync, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ARTWORK_SCHEMA } from "../artwork/constants.js";
import { withFsRetry } from "./fsRetry.js";

export type StoreKind = "story" | "artwork";

export const STORE_KIND_FILE = ".store-kind";

const HEX64_RE = /^[a-f0-9]{64}$/;
const READONLY_ERRNOS = new Set(["EROFS", "EACCES", "EPERM"]);
const LEGACY_EMPTY_STORY_DIRS = new Set(["generations", "staging", "lock", "leases"]);

/** Thrown when a store root has the wrong `.store-kind`, conflicts with the other store type, or uses disallowed symlinks. */
export class StoreKindMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreKindMismatchError";
  }
}

export interface AssertStoreKindOptions {
  /** Create `.store-kind` exclusively (`flag: "wx"`) when safe to do so. */
  create?: boolean;
  /** Accept pre-existing unmarked legacy story stores (`reading/`). */
  allowLegacyStory?: boolean;
  /**
   * Tolerate `EROFS`/`EACCES`/`EPERM` ONLY when attempting to write a new
   * `.store-kind` into an already positively identified legacy story store.
   * Read and validation errors are NEVER suppressed.
   */
  tolerateReadOnlyCreate?: boolean;
  /** Require an existing `.store-kind` matching `expected` (rejects empty or unmarked dirs). */
  requireExisting?: boolean;
}

function isSafeSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

/** Lstat `target`, throwing {@link StoreKindMismatchError} if it is a symlink. Returns `null` on `ENOENT`. */
export async function lstatNotSymlink(
  target: string,
  label?: string,
): Promise<Stats | null> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) {
      throw new StoreKindMismatchError(
        `存储路径包含非法符号链接（${label ?? basename(target)}），已拒绝访问或删除`,
      );
    }
    return info;
  } catch (err) {
    if (err instanceof StoreKindMismatchError) throw err;
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/** Reject a symlink at `target` (tolerates `ENOENT`; propagates all other lstat errors). */
export async function assertNotSymlink(target: string, label?: string): Promise<void> {
  await lstatNotSymlink(target, label);
}

/** Synchronous form of {@link assertNotSymlink} for lock and sync paths. */
export function assertNotSymlinkSync(target: string, label?: string): void {
  try {
    const info = lstatSync(target);
    if (info.isSymbolicLink()) {
      throw new StoreKindMismatchError(
        `存储路径包含非法符号链接（${label ?? basename(target)}），已拒绝访问或删除`,
      );
    }
  } catch (err) {
    if (err instanceof StoreKindMismatchError) throw err;
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw err;
  }
}

async function isRegularFile(target: string): Promise<boolean> {
  try {
    const info = await lstat(target);
    return info.isFile() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function hasGenerationMarkerFile(home: string, markerFile: string): Promise<boolean> {
  const genRoot = join(home, "generations");
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(genRoot);
  } catch {
    return false;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return false;
  let names: string[];
  try {
    names = await readdir(genRoot);
  } catch {
    return false;
  }
  for (const name of names) {
    if (name.startsWith(".")) continue;
    let entryInfo: Stats;
    try {
      entryInfo = await lstat(join(genRoot, name));
    } catch {
      continue;
    }
    if (entryInfo.isSymbolicLink() || !entryInfo.isDirectory()) continue;
    if (await isRegularFile(join(genRoot, name, markerFile))) {
      return true;
    }
  }
  return false;
}

async function hasLegacyStoryPointer(pointerPath: string): Promise<boolean> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(pointerPath);
  } catch {
    return false;
  }
  if (info.isSymbolicLink() || !info.isFile()) return false;
  try {
    const value = (await readFile(pointerPath, "utf8")).trim();
    return HEX64_RE.test(value);
  } catch {
    return false;
  }
}

async function isPositivelyLegacyStoryStore(home: string): Promise<boolean> {
  await assertNotSymlink(join(home, "current"), "current");
  await assertNotSymlink(join(home, "previous"), "previous");
  if (await hasLegacyStoryPointer(join(home, "current"))) return true;
  if (await hasLegacyStoryPointer(join(home, "previous"))) return true;
  return hasGenerationMarkerFile(home, "endfield.sqlite.manifest.json");
}

async function isValidLegacyStoryLockDir(lockDir: string): Promise<boolean> {
  let children: string[];
  try {
    children = await readdir(lockDir);
  } catch {
    return false;
  }
  const allowedLockFiles = new Set(["owner", "beat", "owner.json"]);
  for (const child of children) {
    if (!allowedLockFiles.has(child)) return false;
    const childPath = join(lockDir, child);
    if (!(await isRegularFile(childPath))) return false;
    if (child === "owner" || child === "owner.json") {
      try {
        const parsed: unknown = JSON.parse(await readFile(childPath, "utf8"));
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          typeof (parsed as Record<string, unknown>).pid !== "number"
        ) {
          return false;
        }
      } catch {
        return false;
      }
    } else if (child === "beat") {
      try {
        const raw = (await readFile(childPath, "utf8")).trim();
        if (!/^\d+$/.test(raw)) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * Recognize a narrowly defined legacy empty story store (created before
 * `.store-kind` existed): BOTH `generations` and `staging` must be present as
 * real non-symlink empty directories, all top-level entries must be a subset
 * of `generations`, `staging`, `lock`, `leases`, `leases/` (if present) must
 * be empty, and `lock/` (if present) must contain only valid story lock files.
 */
async function isLegacyEmptyStoryStore(
  home: string,
  entries: readonly string[],
): Promise<boolean> {
  if (!entries.includes("generations") || !entries.includes("staging")) return false;
  for (const name of entries) {
    if (!LEGACY_EMPTY_STORY_DIRS.has(name)) return false;
    let info: Stats;
    try {
      info = await lstat(join(home, name));
    } catch {
      return false;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
  }
  for (const sub of ["generations", "staging", "leases"] as const) {
    if (!entries.includes(sub)) continue;
    let children: string[];
    try {
      children = await readdir(join(home, sub));
    } catch {
      return false;
    }
    if (children.length > 0) return false;
  }
  if (entries.includes("lock")) {
    if (!(await isValidLegacyStoryLockDir(join(home, "lock")))) return false;
  }
  return true;
}

function isValidArtworkStateObject(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== ARTWORK_SCHEMA) return false;
  for (const key of ["current", "previous", "pin"] as const) {
    const val = obj[key];
    if (val !== null && (typeof val !== "string" || !isSafeSegment(val))) {
      return false;
    }
  }
  if (!obj.subscriptions || typeof obj.subscriptions !== "object" || Array.isArray(obj.subscriptions)) {
    return false;
  }
  const sub = obj.subscriptions as Record<string, unknown>;
  if (
    !Array.isArray(sub.groups) ||
    !sub.groups.every((g) => typeof g === "string" && g.length > 0) ||
    typeof sub.includeOriginal !== "boolean"
  ) {
    return false;
  }
  return typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt);
}

async function isPositivelyArtworkStore(home: string): Promise<boolean> {
  const statePath = join(home, "state.json");
  if (!(await isRegularFile(statePath))) return false;
  try {
    const raw = await readFile(statePath, "utf8");
    return isValidArtworkStateObject(JSON.parse(raw));
  } catch {
    return false;
  }
}

async function looksLikeArtworkStore(home: string): Promise<boolean> {
  if (await isPositivelyArtworkStore(home)) return true;
  return hasGenerationMarkerFile(home, "artwork.manifest.json");
}

async function verifyExistingStoreKind(kindPath: string, expected: StoreKind): Promise<void> {
  const info = await lstat(kindPath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new StoreKindMismatchError(
      `存储标记文件 ${STORE_KIND_FILE} 必须是普通文件，已拒绝符号链接或非常规文件`,
    );
  }
  let actual = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    actual = (await readFile(kindPath, "utf8")).trim();
    if (actual.length > 0) break;
    await Bun.sleep(10);
  }
  if (actual !== expected) {
    throw new StoreKindMismatchError(
      `存储目录类型冲突：预期 "${expected}"，但 ${STORE_KIND_FILE} 标记为 "${actual}"，已拒绝混用文本快照与图片资产目录`,
    );
  }
}

async function writeStoreKindExclusive(
  home: string,
  kind: StoreKind,
  tolerateReadOnly: boolean,
): Promise<void> {
  try {
    await mkdir(home, { recursive: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (tolerateReadOnly && code && READONLY_ERRNOS.has(code)) return;
    throw err;
  }
  const target = join(home, STORE_KIND_FILE);
  try {
    await withFsRetry(() =>
      writeFile(target, `${kind}\n`, { encoding: "utf8", flag: "wx" }),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      await verifyExistingStoreKind(target, kind);
      return;
    }
    if (tolerateReadOnly && code && READONLY_ERRNOS.has(code)) {
      return;
    }
    throw err;
  }
}

/**
 * Verify that `home` matches `expected` store kind (`story` or `artwork`).
 * Creates `.store-kind` exclusively (`flag: "wx"`) only when `create: true`
 * and the directory is empty/nonexistent or positively identified as the
 * expected store type. Never writes into arbitrary non-empty unmarked dirs.
 */
export async function assertStoreKind(
  home: string,
  expected: StoreKind,
  options: AssertStoreKindOptions = {},
): Promise<void> {
  const kindPath = join(home, STORE_KIND_FILE);
  try {
    await verifyExistingStoreKind(kindPath, expected);
    return;
  } catch (err) {
    if (err instanceof StoreKindMismatchError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  if (options.requireExisting) {
    throw new StoreKindMismatchError(
      `目录缺少有效的 ${STORE_KIND_FILE}（预期 "${expected}"），已拒绝执行破坏性操作`,
    );
  }

  let entries: string[] | null = null;
  try {
    entries = await readdir(home);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  const isEmpty = entries === null || entries.length === 0;

  if (expected === "story") {
    if (isEmpty) {
      if (options.create) {
        await writeStoreKindExclusive(home, "story", false);
      }
      return;
    }
    if (await looksLikeArtworkStore(home)) {
      throw new StoreKindMismatchError(
        "目标目录疑似图片资产存储目录，已拒绝作为文本快照目录使用",
      );
    }
    if (options.allowLegacyStory) {
      const legacy =
        (await isPositivelyLegacyStoryStore(home)) ||
        (await isLegacyEmptyStoryStore(home, entries!));
      if (!legacy) {
        throw new StoreKindMismatchError(
          `非空目录缺少 ${STORE_KIND_FILE} 且不含旧版文本快照结构，已拒绝作为文本快照目录使用`,
        );
      }
      if (options.create) {
        await writeStoreKindExclusive(
          home,
          "story",
          Boolean(options.tolerateReadOnlyCreate),
        );
      }
      return;
    }
    throw new StoreKindMismatchError(
      `非空目录缺少 ${STORE_KIND_FILE} 标记，已拒绝作为文本快照目录使用`,
    );
  }

  // expected === "artwork"
  if (isEmpty) {
    if (options.create) {
      await writeStoreKindExclusive(home, "artwork", false);
    }
    return;
  }
  if (await isPositivelyLegacyStoryStore(home)) {
    throw new StoreKindMismatchError(
      "目标目录疑似旧版文本快照存储目录，已拒绝作为图片资产目录使用",
    );
  }
  throw new StoreKindMismatchError(
    `非空目录缺少 ${STORE_KIND_FILE} 标记，已拒绝作为图片资产目录使用`,
  );
}

/**
 * Resolve symlinks on the deepest existing ancestor of `target` and re-attach
 * the remaining non-existent path suffix.
 */
export async function resolveCanonicalPath(target: string): Promise<string> {
  let current = resolve(target);
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = dirname(current);
      if (parent === current) {
        return suffix.length > 0 ? join(current, ...suffix.reverse()) : current;
      }
      suffix.push(basename(current));
      current = parent;
    }
  }
}

export function isOutsidePath(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
}

/**
 * Ensure `storyHome` and `artworkHome` resolve to completely distinct,
 * non-nested directory trees (including through symlinks and uncreated leaves).
 */
export async function assertDistinctStorePaths(
  storyHome: string,
  artworkHome: string,
): Promise<void> {
  let realStory = await resolveCanonicalPath(storyHome);
  let realArtwork = await resolveCanonicalPath(artworkHome);
  if (process.platform === "win32") {
    realStory = realStory.toLowerCase();
    realArtwork = realArtwork.toLowerCase();
  }
  const relStoryToArt = relative(realStory, realArtwork);
  const relArtToStory = relative(realArtwork, realStory);
  if (relStoryToArt === "" || !isOutsidePath(relStoryToArt) || !isOutsidePath(relArtToStory)) {
    throw new StoreKindMismatchError(
      "文本快照目录（EF_STORY_HOME）与图片资产目录（EF_ARTWORK_HOME）不能相同或互为父子嵌套，请配置独立的存储目录",
    );
  }
}
