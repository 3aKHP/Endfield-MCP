/**
 * Release discovery rules of the `reading-<resource version>-r<N>` series
 * (contract §7). Pure functions: the release listing itself is fetched by
 * `api/readingRelease.ts`.
 *
 * The order of releases never comes from the API, from publish time or from
 * the Latest flag. It comes from the numbers inside the resource version
 * and the numeric revision, so `r10` beats `r9` and a republication of an
 * older version never displaces a newer one.
 */

import type { ReadingManifest } from "./contract.js";

export interface ReadingTag {
  res: string;
  revision: number;
}

const TAG = /^reading-(.+)-r(\d+)$/;
const NUMBER = /\d+/g;

/** Release tag of one publication. Unsafe characters become `_`. */
export function readingTag(res: string, revision: number): string {
  return `reading-${res.replace(/[^A-Za-z0-9._-]/g, "_")}-r${revision}`;
}

/** Parse a canonical release tag; `null` for anything that is not a published generation. */
export function parseReadingTag(tag: string): ReadingTag | null {
  const m = TAG.exec(tag);
  if (!m?.[1] || !m[2]) return null;
  const revision = Number(m[2]);
  if (!Number.isSafeInteger(revision) || revision < 1 || String(revision) !== m[2]) {
    return null;
  }
  return readingTag(m[1], revision) === tag ? { res: m[1], revision } : null;
}

/**
 * Every number inside a resource version, in order, as the comparable rank
 * (`initial_12641590-7_main_12641590-7` → `[12641590, 7, 12641590, 7]`).
 * A version without any number cannot be ordered and yields `null`.
 */
export function rankResVersion(res: string): number[] | null {
  const ranks = (res.match(NUMBER) ?? []).map(Number);
  return ranks.length && ranks.every(Number.isSafeInteger) ? ranks : null;
}

function compareRank(a: number[], b: number[]): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

/**
 * Compare two canonical reading tags by resource version rank then revision.
 * Returns -1, 0, 1, or `null` when either resource version cannot be ranked.
 */
export function compareReadingTags(a: ReadingTag, b: ReadingTag): number | null {
  const rankA = rankResVersion(a.res);
  const rankB = rankResVersion(b.res);
  if (!rankA || !rankB) return null;
  const cmp = compareRank(rankA, rankB);
  if (cmp !== 0) return cmp;
  return Math.sign(a.revision - b.revision);
}

/** Tag of the publication a manifest describes; also its canonical form. */
export function tagForManifest(
  manifest: Pick<ReadingManifest, "versions" | "revision">,
): string {
  return readingTag(manifest.versions.res, manifest.revision);
}

/** Generation key of an installed or downloaded manifest. */
export function keyOfManifest(
  manifest: Pick<ReadingManifest, "versions" | "revision">,
): ReadingTag {
  return { res: manifest.versions.res, revision: manifest.revision };
}

export interface ReleaseLike {
  tag: string;
  draft: boolean;
  prerelease: boolean;
}

export interface Selection<T> {
  /** The release to install, or `null` when nothing should change. */
  chosen: T | null;
  /** Releases that can never be used, with the reason. */
  skipped: Array<{ tag: string; reason: string }>;
}

export interface SelectionOptions {
  /** An explicit generation lock: first installs use it, updates stop at it. */
  pin?: ReadingTag | null;
}

interface Candidate<T> {
  release: T;
  key: ReadingTag;
  rank: number[];
}

function candidates<T extends ReleaseLike>(
  releases: T[],
): Selection<T> & { valid: Candidate<T>[] } {
  const skipped: Selection<T>["skipped"] = [];
  const valid: Candidate<T>[] = [];
  for (const release of releases) {
    const key = parseReadingTag(release.tag);
    if (release.draft) skipped.push({ tag: release.tag, reason: "草稿" });
    else if (release.prerelease)
      skipped.push({ tag: release.tag, reason: "预发布" });
    else if (!key)
      skipped.push({ tag: release.tag, reason: "不是 reading- 系列标签" });
    else {
      const rank = rankResVersion(key.res);
      if (!rank) skipped.push({ tag: release.tag, reason: "资源版本无法比较" });
      else valid.push({ release, key, rank });
    }
  }
  return { chosen: null, skipped, valid };
}

const sameKey = (a: ReadingTag, b: ReadingTag) =>
  a.res === b.res && a.revision === b.revision;

/**
 * Decide which release to install.
 *
 * - With a pin: that exact generation, unless it is already current.
 * - Without a pin: the highest comparable resource version, then its highest
 *   revision — but only when it is newer than `current`. With no current
 *   generation (first install) the best release wins.
 */
export function selectReadingRelease<T extends ReleaseLike>(
  releases: T[],
  current: ReadingTag | null,
  options: SelectionOptions = {},
): Selection<T> {
  const { skipped, valid } = candidates(releases);
  if (options.pin) {
    const pinned = valid.find((c) => sameKey(c.key, options.pin!));
    for (const c of valid) {
      if (c !== pinned)
        skipped.push({ tag: c.release.tag, reason: "已锁定代际" });
    }
    if (!pinned || (current && sameKey(current, options.pin!))) {
      return { chosen: null, skipped };
    }
    return { chosen: pinned.release, skipped };
  }
  let best: Candidate<T> | null = null;
  for (const c of valid) {
    if (!best) {
      best = c;
      continue;
    }
    const order = compareRank(best.rank, c.rank);
    if (order < 0 || (order === 0 && c.key.revision > best.key.revision))
      best = c;
  }
  if (!best) return { chosen: null, skipped };
  if (current) {
    const rank = rankResVersion(current.res);
    // A current generation that cannot be ordered is never replaced blindly.
    if (!rank) return { chosen: null, skipped };
    const order = compareRank(rank, best.rank);
    const newer =
      order < 0 || (order === 0 && best.key.revision > current.revision);
    if (!newer) return { chosen: null, skipped };
  }
  return { chosen: best.release, skipped };
}
