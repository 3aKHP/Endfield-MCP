/**
 * {@link JsonStore} over a text snapshot: JSON resources come from the
 * snapshot's `resources` table and localized text from its `words` table.
 *
 * It holds an already open, read-only database, so it can never outlive the
 * generation it was created for and never writes.
 */

import type { Database } from "bun:sqlite";
import { READING_SCHEMA } from "../reading/contract.js";
import type { JsonStore } from "./stores.js";

export class SnapshotStore implements JsonStore {
  constructor(
    private readonly db: Database,
    private readonly generation: string,
  ) {}

  exists(path: string): boolean {
    return !!this.db.query("select 1 from resources where path=?").get(path);
  }

  readText(path: string): string {
    const row = this.db
      .query<
        { data: string },
        [string]
      >("select data from resources where path=?")
      .get(path);
    if (!row) throw new Error(`缺少资料 ${path}`);
    return row.data;
  }

  readJson<T = unknown>(path: string): T {
    return JSON.parse(this.readText(path)) as T;
  }

  // The producer writes int64 values as decimal strings, so nothing can be lost.
  readJsonInt64Safe<T = unknown>(path: string): T {
    return this.readJson<T>(path);
  }

  lookupText(lang: string, key: string): string | undefined {
    return this.db
      .query<
        { body: string },
        [string, string]
      >("select body from words where lang=? and k=?")
      .get(lang, key)?.body;
  }

  describe(): string {
    return `${READING_SCHEMA} ${this.generation.slice(0, 12)}`;
  }

  close(): void {
    // The database belongs to the reader that opened it.
  }
}
