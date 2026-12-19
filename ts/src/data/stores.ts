/**
 * Local data access abstraction.
 *
 * Business code only ever touches the {@link JsonStore} interface. Today the
 * only implementation reads from a text snapshot's `resources` table; the
 * projections in this layer do not know that, which keeps them independent
 * of where a resource physically lives.
 *
 * Path conventions are part of the contract: forward slashes, no leading
 * `/`, no `..` segments.
 */

export interface JsonStore {
  exists(path: string): boolean;
  readText(path: string): string;
  readJson<T = unknown>(path: string): T;
  /**
   * Parse JSON with localization ids kept exact. Endfield stores them as
   * int64 numbers beyond the safe integer range; an implementation returns
   * them as decimal strings here (a snapshot already stores them as strings).
   */
  readJsonInt64Safe<T = unknown>(path: string): T;
  /**
   * Localized text of a key in a language. `undefined` when the key has no
   * entry in that language; an empty string when the entry is untranslated.
   * Absent on a store without localization data.
   */
  lookupText?(lang: string, key: string): string | undefined;
  /** Short human-readable identification, for logs. */
  describe(): string;
  close(): void;
}
