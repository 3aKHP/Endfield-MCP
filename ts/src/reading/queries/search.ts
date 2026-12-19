/**
 * Text search over the snapshot.
 *
 * Two modes share one query shape and one paging. The default matches a
 * continuous substring. The regex mode runs the pattern under a hard time
 * budget in a worker. Both can be narrowed to one domain and to one speaker,
 * and both return text of unknown use when no domain is given.
 *
 * A hit is a localization key with its references kept apart: the same body
 * used in ten places is one hit with ten references. Each hit says how much
 * is known about its use and how to open the full text.
 */

import type { ReadingAccess } from "../access.js";
import { openReference, type OpenTarget } from "../openers.js";
import { REGEX_MAX_LENGTH, searchRegex } from "../regexSearch.js";
import { ORIGIN_KINDS, type OriginKind } from "../types.js";
import { searchWords, type Reference, type SearchPage } from "../words.js";
import { continuation } from "./page.js";

/** Hits per page. */
export const SEARCH_LIMIT = 16;
/** Characters of a body shown in a hit; the full text is one call away. */
export const SEARCH_BODY_CHARS = 200;
/** References listed per hit. */
export const SEARCH_REFERENCES = 4;

export const SEARCH_KINDS = [...ORIGIN_KINDS, "all"] as const;
export type SearchScope = (typeof SEARCH_KINDS)[number];

export interface SearchParams {
  scope: SearchScope;
  query: string;
  mode: "literal" | "regex";
  lang: string;
  speaker?: string;
  offset: number;
}

export type TextUsage =
  /** Referenced by a reader this server has: a dialogue, a voice line, a document… */
  | "known"
  /** Only referenced from inside a data table; what the table uses it for is not resolved. */
  | "table"
  /** No reference at all: the key exists but nothing known uses it. */
  | "unlinked";

export interface SearchHit {
  k: string;
  /** Start of the body; `truncated` says whether there is more. */
  body: string;
  length: number;
  truncated: boolean;
  lang: string;
  usage: TextUsage;
  /** How many places reference the key, across every domain. */
  referenceCount: number;
  /** The same body is used in more than one place. */
  reused: boolean;
  /** References inside the requested scope, at most SEARCH_REFERENCES. */
  origins: Array<Reference & { open?: OpenTarget }>;
  /** Read the full text in every language. */
  open: OpenTarget;
}

export type SearchResult = SearchPage<SearchHit> & {
  snapshot: string | null;
  scope: SearchScope;
  mode: "literal" | "regex";
  speaker: string | null;
  regexMaxLength: number;
  continue?: OpenTarget;
};

function usageOf(origins: Reference[]): TextUsage {
  if (!origins.length) return "unlinked";
  return origins.every((o) => o.kind === "table") ? "table" : "known";
}

function present(hit: SearchHit, scope: SearchScope): SearchHit {
  const origins = hit.origins
    .filter((o) => scope === "all" || scope === o.kind)
    .slice(0, SEARCH_REFERENCES)
    .map((o) => ({ ...o, open: openReference({ ...o, k: hit.k }, hit.lang) }));
  return { ...hit, origins };
}

export function checkSearchParams(p: SearchParams): void {
  if (p.speaker !== undefined && !p.speaker.trim())
    throw Error("speaker 不能为空");
  if (p.mode === "regex" && p.query.length > REGEX_MAX_LENGTH) {
    throw Error(`正则表达式过长，最多 ${REGEX_MAX_LENGTH} 个字符`);
  }
}

/** Search one page of text. Throws a Chinese message for an invalid request. */
export async function search(
  access: ReadingAccess,
  p: SearchParams,
): Promise<SearchResult> {
  checkSearchParams(p);
  const reader = access.get();
  const kind = p.scope === "all" ? undefined : (p.scope as OriginKind);
  const query = {
    query: p.query,
    lang: p.lang,
    offset: p.offset,
    limit: SEARCH_LIMIT,
    kind,
    speaker: p.speaker,
  };
  const found =
    p.mode === "regex"
      ? await searchRegex(reader.db, query)
      : searchWords(reader.db, query);
  const rows = found.rows.map(
    (hit): SearchHit => ({
      k: hit.k,
      body: hit.body.slice(0, SEARCH_BODY_CHARS),
      length: hit.body.length,
      truncated: hit.body.length > SEARCH_BODY_CHARS,
      lang: hit.lang,
      usage: usageOf(hit.origins),
      referenceCount: hit.origins.length,
      reused: hit.origins.length > 1,
      origins: hit.origins,
      open: {
        tool: "ef_document",
        arguments: { kind: "text", target: hit.k, lang: hit.lang },
      },
    }),
  );
  const next = rows.length > 0 && found.next !== null ? found.next : null;
  return {
    snapshot: reader.snapshot,
    scope: p.scope,
    mode: p.mode,
    lang: p.lang,
    speaker: p.speaker ?? null,
    regexMaxLength: REGEX_MAX_LENGTH,
    offset: p.offset,
    next,
    rows: rows.map((hit) => present(hit, p.scope)),
    continue: continuation(
      "ef_search",
      {
        scope: p.scope,
        query: p.query,
        mode: p.mode,
        lang: p.lang,
        speaker: p.speaker,
      },
      next,
    ),
  };
}
