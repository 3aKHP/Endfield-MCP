/**
 * Memory-budget enforcement and prioritized cache eviction (Issue #23).
 *
 * When process RSS exceeds `EF_MEMORY_BUDGET_MB` (default 384 MiB; set to
 * `0` to disable), evicts rebuildable caches in empirical memory-savings
 * order while keeping the default-language i18n table and small high-hit
 * CharacterTable resident:
 *   1. Non-default i18n language tables (largest per-item win)
 *   2. Story full-text search index (`search.json`)
 *   3. Story catalog & chapter caches
 *   4. Worldview search corpus & document caches
 */

import { createLogger } from "../utils/log.js";
import { recordCacheClear, type CacheDomain } from "./cacheStats.js";
import { clearChapterCache, storyChapterCacheStats } from "./storyChapters.js";
import { clearStoryCatalogCaches, storyCoreCacheStats } from "./storyCore.js";
import { clearSearchCache, storySearchCacheStats } from "./storySearch.js";
import { evictNonDefaultLanguages } from "./texts.js";
import {
  clearDocumentCaches,
  worldviewDocumentCacheStats,
} from "./worldviewDocuments.js";
import {
  clearWorldviewSearchCache,
  worldviewSearchCacheStats,
} from "./worldviewSearch.js";

export const DEFAULT_MEMORY_BUDGET_MB = 384;

const BYTES_PER_MIB = 1024 * 1024;
const memLog = createLogger("ef.memory");

export interface BudgetEvictionResult {
  triggered: boolean;
  rssMiB: number;
  budgetMiB: number;
  evicted: string[];
}

/**
 * Parse `EF_MEMORY_BUDGET_MB` (MiB). Returns `0` when explicitly disabled,
 * or `DEFAULT_MEMORY_BUDGET_MB` when unset/invalid.
 */
export function resolveMemoryBudgetMb(): number {
  const raw = process.env.EF_MEMORY_BUDGET_MB?.trim();
  if (!raw) return DEFAULT_MEMORY_BUDGET_MB;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MEMORY_BUDGET_MB;
  return parsed;
}

/**
 * Check current process RSS against `EF_MEMORY_BUDGET_MB` and evict
 * rebuildable caches if over budget.
 *
 * Accepts optional overrides for deterministic unit testing.
 */
export function enforceMemoryBudget(
  currentRssBytes = process.memoryUsage().rss,
  budgetMb = resolveMemoryBudgetMb(),
): BudgetEvictionResult {
  const rssMiB = currentRssBytes / BYTES_PER_MIB;
  if (budgetMb <= 0 || rssMiB <= budgetMb) {
    return { triggered: false, rssMiB, budgetMiB: budgetMb, evicted: [] };
  }

  const evicted: string[] = [];
  const clearedDomains = new Set<CacheDomain>();

  // 1. Non-default i18n languages (biggest per-language memory consumer).
  const evictedLangs = evictNonDefaultLanguages();
  if (evictedLangs.length > 0) {
    evicted.push(`texts:${evictedLangs.join(",")}`);
    clearedDomains.add("texts");
  }

  // 2. Story full-text search index (~20 MiB, cheap to reload on demand).
  const ss = storySearchCacheStats();
  if (ss.searchIndexLoaded || ss.entryMapLoaded) {
    clearSearchCache();
    evicted.push("story:search");
    clearedDomains.add("story");
  }

  // 3. Story catalog & chapter caches.
  const sc = storyCoreCacheStats();
  const sch = storyChapterCacheStats();
  if (sc.entriesLoaded || sc.missionsLoaded || sch.loaded) {
    clearChapterCache();
    clearStoryCatalogCaches();
    evicted.push("story:catalog");
    clearedDomains.add("story");
  }

  // 4. Worldview search corpus & document caches.
  const wvs = worldviewSearchCacheStats();
  const wvd = worldviewDocumentCacheStats();
  if (wvs.corpusLoaded || wvd.firstLvCategoryLoaded || wvd.wikiEntryDataLoaded) {
    clearWorldviewSearchCache();
    clearDocumentCaches();
    evicted.push("worldview:derived");
    clearedDomains.add("worldview");
  }

  for (const domain of clearedDomains) {
    recordCacheClear(domain, "memory_budget");
  }

  if (evicted.length > 0) {
    memLog(
      "WARN",
      `rss=${rssMiB.toFixed(1)}MiB exceeded budget=${budgetMb}MiB; evicted=[${evicted.join(" ")}]`,
    );
  }

  return { triggered: true, rssMiB, budgetMiB: budgetMb, evicted };
}
