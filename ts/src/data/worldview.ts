/**
 * Worldview domain — public facade and lifecycle orchestration.
 *
 * Thin re-export barrel over the three sub-modules:
 *   - `./worldviewCore.js`       — store binding, TextTable bridge, catalog loading
 *   - `./worldviewCategories.js` — PRTS category / wiki category listing
 *   - `./worldviewDocuments.js`  — single-item reads + wiki entry reads
 *
 * All consumers import from `./worldview.js`, so the split is invisible to
 * them. Full-text search over these documents is `ef_search`.
 *
 * ## Lifecycle orchestration
 *
 * `bindWorldviewStore` and `clearWorldviewCaches` live here rather than in
 * `worldviewCore` because they must reset caches scattered across all four
 * sub-modules. Keeping the orchestrator in the barrel means `worldviewCore`
 * does not import its siblings, preserving a clean one-directional
 * dependency: barrel → core/categories/documents/search; the latter three
 * → core.
 *
 * A generation never changes while the process runs, so the caches are
 * reset only when a store is bound (tests bind several stores in a row).
 */

import type { JsonStore } from "./stores.js";
import {
  setWorldviewStore,
  clearWorldviewCatalogCaches,
} from "./worldviewCore.js";
import { clearDocumentCaches } from "./worldviewDocuments.js";

// ---------------------------------------------------------------------------
// Lifecycle orchestrators
// ---------------------------------------------------------------------------

/**
 * Wire the JsonStore and atomically reset every worldview-domain cache.
 *
 * Called once at startup (`server.ts`) and from smoke scripts. After this
 * returns, the next catalog/search/document access re-reads from the new store.
 */
export function bindWorldviewStore(store: JsonStore): void {
  setWorldviewStore(store);
  clearWorldviewCaches();
}

/**
 * Reset every cache in the worldview domain. The order does not matter; core
 * is cleared last for readability, as it holds what the others build on.
 */
export function clearWorldviewCaches(): void {
  clearDocumentCaches();
  clearWorldviewCatalogCaches();
}

// ---------------------------------------------------------------------------
// Public API re-exports (the domain's import surface)
// ---------------------------------------------------------------------------

export { hasWorldviewData } from "./worldviewCore.js";
export {
  listLoreCategories,
  listLoreGroups,
  listWikiCategories,
  listWikiGroups,
} from "./worldviewCategories.js";
export {
  getLoreContentId,
  setLoreContentId,
  readLoreDocument,
  listItemsByGroup,
  readWikiEntry,
  wikiEntriesForPrts,
  wikiEntriesInGroup,
} from "./worldviewDocuments.js";
