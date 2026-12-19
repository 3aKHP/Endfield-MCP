/**
 * Localization resolution.
 *
 * Most tables store `{ id, text }` references whose `text` is empty; the
 * string lives in the localization data under `id`. This module owns that
 * lookup for the character and worldview projections. It is hash-only: the
 * lookup itself belongs to the bound store (see `JsonStore.lookupText`), so
 * this layer never knows where localized text physically lives.
 *
 * ## Key format
 *
 * Localization ids are int64 hashes beyond the safe integer range, so they
 * are kept as strings end to end. Tables must therefore be parsed with
 * `readJsonInt64Safe()`, and callers convert with `String(loc.id)`.
 */

import { DEFAULT_LANGUAGE, LANGUAGES, type Language } from "./languages.js";
import type { JsonStore } from "./stores.js";

/** The `{ id, text }` shape embedded in nearly every Endfield table. */
export interface LocalizedText {
  id: string;
  text: string;
}

/** Language codes of the text snapshot. */
export type LanguageCode = Language;

let _store: JsonStore | null = null;
let _defaultLang: LanguageCode = DEFAULT_LANGUAGE;

/** Wire the store that answers localization lookups. Called once at startup. */
export function bindTextStore(store: JsonStore): void {
  _store = store;
}

function find(lang: LanguageCode, key: string): string | undefined {
  if (_store === null) {
    throw new Error(
      "Text resolver used before bindTextStore() — call it once at startup.",
    );
  }
  return _store.lookupText?.(lang, key);
}

/**
 * Resolve a `{ id, text }` object to an actual string.
 *
 * If `text` is non-empty it is returned directly. Otherwise the id is looked
 * up in the requested (or default) language. On a miss the fallback is
 * returned, by default the id itself, so that a caller can see that a
 * reference did not resolve instead of getting an empty string.
 */
export function resolveText(
  loc: LocalizedText | undefined | null,
  lang?: LanguageCode,
  fallback?: string,
): string {
  if (loc === undefined || loc === null) {
    return fallback ?? "";
  }
  if (loc.text && loc.text.length > 0) {
    return loc.text;
  }
  try {
    const hit = find(lang ?? _defaultLang, String(loc.id));
    if (typeof hit === "string") return hit;
  } catch {
    // Nothing is bound yet, or the store has no localization: fall through.
  }
  return fallback ?? String(loc.id);
}

/**
 * Resolve in a specific language, returning `null` on a miss. Used where a
 * caller must tell "no text" from text that happens to equal the fallback.
 */
export function tryResolveText(
  loc: LocalizedText | undefined | null,
  lang: LanguageCode,
): string | null {
  if (loc === undefined || loc === null) return null;
  if (loc.text && loc.text.length > 0) return loc.text;
  try {
    const hit = find(lang, String(loc.id));
    return typeof hit === "string" ? hit : null;
  } catch {
    return null;
  }
}

/**
 * The same localization in every language of the snapshot, `null` where a
 * language has no entry.
 */
export function resolveTextAllLanguages(
  loc: LocalizedText | undefined | null,
): Record<LanguageCode, string | null> {
  const out = {} as Record<LanguageCode, string | null>;
  for (const lang of LANGUAGES) {
    out[lang] = tryResolveText(loc, lang);
  }
  return out;
}
