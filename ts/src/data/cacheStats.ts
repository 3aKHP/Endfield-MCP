/**
 * Aggregate read-only cache observability across all data domains.
 *
 * Collects loaded state and entry counts from every module-level singleton
 * cache without triggering any lazy loads, and tracks recent cache-clear
 * events (e.g. background sync updates or future memory-budget evictions).
 */

import { characterCacheStats } from "./characterTable.js";
import { storyChapterCacheStats } from "./storyChapters.js";
import { storyCoreCacheStats } from "./storyCore.js";
import { storySearchCacheStats } from "./storySearch.js";
import { textCacheStats } from "./texts.js";
import { worldviewCoreCacheStats } from "./worldviewCore.js";
import { worldviewDocumentCacheStats } from "./worldviewDocuments.js";
import { worldviewSearchCacheStats } from "./worldviewSearch.js";

export type CacheDomain = "texts" | "characters" | "story" | "worldview";
export type CacheClearReason = "sync_update" | "memory_budget" | "manual";

export interface CacheClearEvent {
  domain: CacheDomain;
  reason: CacheClearReason;
  at: string;
}

export interface CacheStatsSnapshot {
  texts: ReturnType<typeof textCacheStats>;
  characters: ReturnType<typeof characterCacheStats>;
  story: {
    core: ReturnType<typeof storyCoreCacheStats>;
    chapters: ReturnType<typeof storyChapterCacheStats>;
    search: ReturnType<typeof storySearchCacheStats>;
  };
  worldview: {
    core: ReturnType<typeof worldviewCoreCacheStats>;
    documents: ReturnType<typeof worldviewDocumentCacheStats>;
    search: ReturnType<typeof worldviewSearchCacheStats>;
  };
  lastCleared: Partial<Record<CacheDomain, CacheClearEvent>>;
}

const _lastCleared: Partial<Record<CacheDomain, CacheClearEvent>> = {};

/** Record a cache invalidation event for observability. */
export function recordCacheClear(
  domain: CacheDomain,
  reason: CacheClearReason,
): void {
  _lastCleared[domain] = {
    domain,
    reason,
    at: new Date().toISOString(),
  };
}

/** Reset recorded clear history (for unit tests). */
export function resetCacheClearHistory(): void {
  for (const key of Object.keys(_lastCleared) as CacheDomain[]) {
    delete _lastCleared[key];
  }
}

/** Return a point-in-time read-only snapshot of all in-memory data caches. */
export function getCacheStats(): CacheStatsSnapshot {
  return {
    texts: textCacheStats(),
    characters: characterCacheStats(),
    story: {
      core: storyCoreCacheStats(),
      chapters: storyChapterCacheStats(),
      search: storySearchCacheStats(),
    },
    worldview: {
      core: worldviewCoreCacheStats(),
      documents: worldviewDocumentCacheStats(),
      search: worldviewSearchCacheStats(),
    },
    lastCleared: { ..._lastCleared },
  };
}

/** Format a compact single-line summary suitable for per-call perf logs. */
export function formatCacheSummary(stats: CacheStatsSnapshot): string {
  const textsPart =
    stats.texts.languagesLoaded.length > 0
      ? stats.texts.languagesLoaded
          .map((lang) => `${lang}:${stats.texts.byLanguage[lang] ?? 0}`)
          .join(",")
      : "none";

  const charsPart = stats.characters.loaded
    ? String(stats.characters.entryCount)
    : "0";

  const storyParts: string[] = [];
  if (stats.story.core.entriesLoaded) {
    storyParts.push(`idx:${stats.story.core.entryCount}`);
  }
  if (stats.story.chapters.loaded) {
    storyParts.push(`ch:${stats.story.chapters.chapterCount}`);
  }
  if (stats.story.search.searchIndexLoaded) {
    storyParts.push(`srch:${stats.story.search.searchIndexEntries}`);
  }
  const storyPart = storyParts.length > 0 ? storyParts.join("/") : "none";

  const wvParts: string[] = [];
  if (stats.worldview.core.allItemsLoaded) {
    wvParts.push(`items:${stats.worldview.core.allItemCount}`);
  }
  if (stats.worldview.core.richContentLoaded) {
    wvParts.push(`rc:${stats.worldview.core.richContentEntries}`);
  }
  if (stats.worldview.documents.wikiEntryDataLoaded) {
    wvParts.push(`wiki:${stats.worldview.documents.wikiEntryCount}`);
  }
  if (stats.worldview.search.corpusLoaded) {
    wvParts.push(`corpus:${stats.worldview.search.corpusDocs}`);
  }
  const wvPart = wvParts.length > 0 ? wvParts.join("/") : "none";

  return `texts=${textsPart} chars=${charsPart} story=${storyPart} wv=${wvPart}`;
}
