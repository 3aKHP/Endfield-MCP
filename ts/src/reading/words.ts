/**
 * Localized text of the snapshot: the `words` table and the search over it.
 *
 * A word is a localization key with one body per language. The same key can
 * be used in many places, so searching returns the key and its body, and the
 * references (`origin` rows) are fetched separately and never collapsed: a
 * body shared by ten scenes is one word with ten references.
 */

import type { Database } from "bun:sqlite";
import type { OriginKind, OriginRow } from "./types.js";

export type Reference = Pick<
  OriginRow,
  "kind" | "src" | "scene" | "actor" | "seq"
>;

export interface WordHit {
  k: string;
  /** Body in `lang`; empty when that language has no translation. */
  body: string;
  lang: string;
  translated: boolean;
  origins: Reference[];
}

export interface SearchQuery {
  query: string;
  lang: string;
  offset: number;
  limit: number;
  /** Narrow to one domain; `all` or `undefined` also returns text of unknown use. */
  kind?: OriginKind | "all";
  /** Only words referenced for this speaker or owner. */
  speaker?: string;
}

export interface SearchPage<T extends { k: string }> {
  lang: string;
  offset: number;
  next: number | null;
  rows: T[];
}

/** Every reference of a localization key, in table order. */
export function referencesOf(db: Database, key: string): Reference[] {
  return db
    .query<
      Reference,
      [string]
    >("select kind,src,scene,actor,seq from origin where k=? order by src")
    .all(key);
}

/** Reject queries or paging that would cost more than a page should. */
export function checkSearchQuery(q: SearchQuery): void {
  if (
    !q.query.trim() ||
    !Number.isSafeInteger(q.offset) ||
    q.offset < 0 ||
    !Number.isSafeInteger(q.limit) ||
    q.limit < 1 ||
    q.limit > 100
  ) {
    throw Error("检查查询或分页参数");
  }
}

function attach(
  db: Database,
  lang: string,
  found: Array<{ k: string; body: string }>,
): WordHit[] {
  return found.map((row) => ({
    ...row,
    lang,
    translated: row.body !== "",
    origins: referencesOf(db, row.k),
  }));
}

/** Substring search over one language, narrowed by domain and speaker. */
export function searchWords(db: Database, q: SearchQuery): SearchPage<WordHit> {
  checkSearchQuery(q);
  const kind = q.kind && q.kind !== "all" ? q.kind : "";
  const found = db
    .query<
      { k: string; body: string },
      [string, string, string, string, string, string, number, number]
    >(
      `select k,body from words where lang=? and instr(body,?)
        and (?='' or exists(select 1 from origin where origin.k=words.k and kind=?))
        and (?='' or exists(select 1 from origin where origin.k=words.k and actor=?))
        order by k limit ? offset ?`,
    )
    .all(
      q.lang,
      q.query,
      kind,
      kind,
      q.speaker ?? "",
      q.speaker ?? "",
      q.limit + 1,
      q.offset,
    );
  return {
    lang: q.lang,
    offset: q.offset,
    next: found.length > q.limit ? q.offset + q.limit : null,
    rows: attach(db, q.lang, found.slice(0, q.limit)),
  };
}

/**
 * Turn the matches of a regex scan into the same page shape as the
 * substring search. `found` holds only the page; `hasMore` says whether the
 * scan found matches beyond it.
 */
export function pageFromKeys(
  db: Database,
  q: SearchQuery,
  found: Array<{ k: string; body: string }>,
  hasMore: boolean,
): SearchPage<WordHit> {
  return {
    lang: q.lang,
    offset: q.offset,
    next: hasMore ? q.offset + q.limit : null,
    rows: attach(db, q.lang, found.slice(0, q.limit)),
  };
}

/** Body of one key in one language; `undefined` when the key has none there. */
export function lookupWord(
  db: Database,
  lang: string,
  key: string,
): string | undefined {
  return db
    .query<
      { body: string },
      [string, string]
    >("select body from words where lang=? and k=?")
    .get(lang, key)?.body;
}

/** Non-empty bodies of one key in every language that has it. */
export function translationsOf(
  db: Database,
  key: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { lang, body } of db
    .query<
      { lang: string; body: string },
      [string]
    >("select lang,body from words where k=? and body<>'' order by lang")
    .all(key)) {
    out[lang] = body;
  }
  return out;
}
