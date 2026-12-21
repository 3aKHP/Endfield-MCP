/**
 * Store-kind isolation and path-distinctness guards.
 *
 * Prevents the text-snapshot store (`story`) and the artwork asset store
 * (`artwork`) from sharing a directory, nesting inside one another, or running
 * each other's prune/install routines on the wrong root.
 */

import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withFsRetry } from "../reading/fsRetry.js";

export type StoreKind = "story" | "artwork";

export const STORE_KIND_FILE = ".store-kind";

/** Thrown when a store root has the wrong `.store-kind` or conflicts with the other store type. */
export class StoreKindMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreKindMismatchError";
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function hasGenerationMarkerFile(home: string, markerFile: string): Promise<boolean> {
  const genRoot = join(home, "generations");
  let names: string[];
  try {
    names = await readdir(genRoot);
  } catch {
    return false;
  }
  for (const name of names) {
    if (await pathExists(join(genRoot, name, markerFile))) {
      return true;
    }
  }
  return false;
}

async function looksLikeLegacyStoryStore(home: string): Promise<boolean> {
  if (await pathExists(join(home, "current"))) return true;
  if (await pathExists(join(home, "previous"))) return true;
  return hasGenerationMarkerFile(home, "endfield.sqlite.manifest.json");
}

async function looksLikeArtworkStore(home: string): Promise<boolean> {
  if (await hasGenerationMarkerFile(home, "artwork.manifest.json")) return true;
  return (await pathExists(join(home, "state.json"))) && (await pathExists(join(home, "objects")));
}

async function writeStoreKindAtomic(home: string, kind: StoreKind): Promise<void> {
  await mkdir(home, { recursive: true });
  const target = join(home, STORE_KIND_FILE);
  const tmp = join(home, `${STORE_KIND_FILE}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${kind}\n`, "utf8");
  try {
    await withFsRetry(() => rename(tmp, target));
  } catch (err) {
    await withFsRetry(() => rm(tmp, { force: true })).catch(() => undefined);
    throw err;
  }
}

/**
 * Verify that `home` matches `expected` store kind (`story` or `artwork`).
 * Optionally creates `.store-kind` atomically when safe to do so.
 */
export async function assertStoreKind(
  home: string,
  expected: StoreKind,
  options: { create?: boolean; allowLegacyStory?: boolean } = {},
): Promise<void> {
  const kindPath = join(home, STORE_KIND_FILE);
  try {
    const raw = await readFile(kindPath, "utf8");
    const actual = raw.trim();
    if (actual !== expected) {
      throw new StoreKindMismatchError(
        `存储目录类型冲突：预期 "${expected}"，但 ${STORE_KIND_FILE} 标记为 "${actual}"，已拒绝混用文本快照与图片资产目录`,
      );
    }
    return;
  } catch (err) {
    if (err instanceof StoreKindMismatchError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  let entries: string[] | null = null;
  try {
    entries = await readdir(home);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  const isEmpty = entries === null || entries.length === 0;

  if (expected === "story") {
    if (!isEmpty && (await looksLikeArtworkStore(home))) {
      throw new StoreKindMismatchError(
        "目标目录疑似图片资产存储目录，已拒绝作为文本快照目录使用",
      );
    }
    if (options.allowLegacyStory) {
      const hasLegacyMarker =
        !isEmpty &&
        ((await pathExists(join(home, "generations"))) ||
          (await pathExists(join(home, "current"))) ||
          (await pathExists(join(home, "previous"))));
      if (!isEmpty && !hasLegacyMarker) {
        throw new StoreKindMismatchError(
          `目录缺少 ${STORE_KIND_FILE} 且不含旧版文本快照结构，已拒绝作为文本快照目录使用`,
        );
      }
      if (options.create) {
        await writeStoreKindAtomic(home, "story");
      }
      return;
    }
    if (!isEmpty) {
      throw new StoreKindMismatchError(
        `非空目录缺少 ${STORE_KIND_FILE} 标记，已拒绝作为文本快照目录使用`,
      );
    }
    if (options.create) {
      await writeStoreKindAtomic(home, "story");
    }
    return;
  }

  // expected === "artwork"
  if (!isEmpty && (await looksLikeLegacyStoryStore(home))) {
    throw new StoreKindMismatchError(
      "目标目录疑似旧版文本快照存储目录，已拒绝作为图片资产目录使用",
    );
  }
  if (options.create) {
    await writeStoreKindAtomic(home, "artwork");
  }
}

/**
 * Resolve symlinks on the deepest existing ancestor of `target` and re-attach
 * the remaining non-existent path suffix.
 */
async function resolveCanonicalPath(target: string): Promise<string> {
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

function isOutside(rel: string): boolean {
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
  if (relStoryToArt === "" || !isOutside(relStoryToArt) || !isOutside(relArtToStory)) {
    throw new StoreKindMismatchError(
      "文本快照目录（EF_STORY_HOME）与图片资产目录（EF_ARTWORK_HOME）不能相同或互为父子嵌套，请配置独立的存储目录",
    );
  }
}
