/**
 * Document queries: the things a reader opens once a search hit or a catalog
 * row points at them.
 *
 * - `lore` and `wiki` read whole documents through the worldview projections.
 * - `scene` lists the source records of a scene in table order, with the
 *   missions that reference it and the call that reads it as a story.
 * - `text` reads one localization key: its text in every language, which
 *   languages lack it, and every place that references it.
 */

import * as lore from "../../data/worldview.js";
import { LANGUAGES } from "../../data/languages.js";
import type { ReadingAccess } from "../access.js";
import { openReference, openScene, type OpenTarget } from "../openers.js";
import { referencesOf, translationsOf } from "../words.js";
import { RECORDS_PER_PAGE, continuation, slice, type Page } from "./page.js";

export const DOCUMENT_KINDS = ["lore", "wiki", "scene", "text"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

type Row = Record<string, unknown> & { open?: OpenTarget };

/** A document response: always a page, sometimes a single-row one. */
export interface DocumentResult extends Page<Row> {
  snapshot: string | null;
  kind: DocumentKind;
  target: string;
  lang: string | null;
  /** Markdown rendering of the same content; present for readable documents. */
  markdown?: string;
  [extra: string]: unknown;
}

function notFound(what: string, target: string, hint: string): never {
  throw Error(`未找到${what}「${target}」。${hint}`);
}

function loreDocument(
  reader: ReturnType<ReadingAccess["get"]>,
  target: string,
): DocumentResult {
  const doc = lore.readLoreDocument(target);
  if (!doc) notFound("文献", target, "请用 ef_catalog 的 lore 范围逐级浏览");
  const related = lore.wikiEntriesForPrts(target).map((entryId) => ({
    entryId,
    open: {
      tool: "ef_document",
      arguments: { kind: "wiki", target: entryId },
    } satisfies OpenTarget,
  }));
  const result: DocumentResult = {
    // The document's own fields stay at the top level, as the reader returns them.
    ...doc,
    snapshot: reader.snapshot,
    kind: "lore",
    target,
    lang: "CN",
    offset: 0,
    total: 1,
    next: null,
    rows: [{ ...doc }],
    category: {
      categoryId: doc.categoryId,
      open: {
        tool: "ef_catalog",
        arguments: { scope: "lore", parent: doc.categoryId },
      },
    },
    group: {
      firstLvId: doc.firstLvId,
      open: {
        tool: "ef_catalog",
        arguments: { scope: "lore", parent: doc.firstLvId },
      },
    },
    search: {
      tool: "ef_search",
      arguments: { scope: "rich", query: doc.title },
    },
    relatedWiki: related,
    markdown: [`# ${doc.title} · ${target}`, doc.body]
      .filter(Boolean)
      .join("\n\n"),
  };
  const contentId = lore.getLoreContentId(doc);
  if (contentId) lore.setLoreContentId(result, contentId);
  return result;
}

function wikiEntry(
  reader: ReturnType<ReadingAccess["get"]>,
  target: string,
): DocumentResult {
  const entry = lore.readWikiEntry(target);
  if (!entry)
    notFound("百科条目", target, "请用 ef_catalog 的 wiki 范围逐级浏览");
  return {
    ...entry,
    snapshot: reader.snapshot,
    kind: "wiki",
    target,
    lang: "CN",
    offset: 0,
    total: 1,
    next: null,
    rows: [{ ...entry }],
    group: {
      groupId: entry.groupId,
      open: {
        tool: "ef_catalog",
        arguments: { scope: "wiki", parent: entry.groupId },
      },
    },
    lore: entry.prtsId
      ? {
          itemId: entry.prtsId,
          open: {
            tool: "ef_document",
            arguments: { kind: "lore", target: entry.prtsId },
          },
        }
      : null,
  };
}

/**
 * A target the snapshot knows but that has no source records: a dialogue
 * graph, or a chat thread in the `sns` table. It still opens, just without
 * the record list.
 */
function openableWithoutRecords(
  reader: ReturnType<ReadingAccess["get"]>,
  target: string,
): boolean {
  return (
    reader.isGraph(target) ||
    !!reader.db.query("select 1 from sns where id=?").get(target)
  );
}

function sceneRecords(
  reader: ReturnType<ReadingAccess["get"]>,
  target: string,
  lang: string,
  offset: number,
): DocumentResult {
  const records = reader.records(target, lang);
  if (
    !records.length &&
    !reader.hasText(target) &&
    !openableWithoutRecords(reader, target)
  ) {
    notFound("资料", target, "请从 ef_search 或 ef_timeline 的命中中取得标识");
  }
  const args = { kind: "scene", target, lang };
  const rows: Row[] = records.map((r) => ({
    ...r,
    open: openReference(r, lang),
  }));
  return {
    snapshot: reader.snapshot,
    kind: "scene",
    target,
    lang,
    ...slice(rows, offset, RECORDS_PER_PAGE),
    order: "资料排列，不代表演出顺序",
    read: openScene(reader, target, lang),
    links: reader.db
      .query<{ m: string; q: string; role: string; path: string }, [string]>(
        "select m,q,role,path from links where scene=? order by m,q",
      )
      .all(target)
      .map((l) => ({ ...l, open: storyOpen(l.m) })),
    continue: continuation(
      "ef_document",
      args,
      rows.length > offset + RECORDS_PER_PAGE
        ? offset + RECORDS_PER_PAGE
        : null,
    ),
  };
}

const storyOpen = (mission: string): OpenTarget => ({
  tool: "ef_timeline",
  arguments: { kind: "mission", target: mission },
});

function text(
  reader: ReturnType<ReadingAccess["get"]>,
  target: string,
  lang: string,
  offset: number,
): DocumentResult {
  const body = translationsOf(reader.db, target);
  if (!Object.keys(body).length)
    notFound("原文", target, "本地化键来自 ef_search 的命中");
  const refs = referencesOf(reader.db, target);
  const args = { kind: "text", target, lang };
  const rows: Row[] = refs.map((r) => ({
    ...r,
    open: openReference({ ...r, k: target }, lang),
  }));
  return {
    snapshot: reader.snapshot,
    kind: "text",
    target,
    lang,
    ...slice(rows, offset, RECORDS_PER_PAGE),
    k: target,
    body: body[lang] ?? body.CN ?? Object.values(body)[0] ?? "",
    langUsed: body[lang]
      ? lang
      : body.CN
        ? "CN"
        : (Object.keys(body)[0] ?? lang),
    translations: body,
    missingLanguages: LANGUAGES.filter((l) => !(l in body)),
    referenceCount: refs.length,
    continue: continuation(
      "ef_document",
      args,
      refs.length > offset + RECORDS_PER_PAGE
        ? offset + RECORDS_PER_PAGE
        : null,
    ),
  };
}

/** Read one document. Throws a Chinese message when the target does not exist. */
export function readDocument(
  access: ReadingAccess,
  p: { kind: DocumentKind; target: string; lang: string; offset: number },
): DocumentResult {
  const reader = access.get();
  switch (p.kind) {
    case "lore":
    case "wiki":
      if (p.lang !== "CN")
        throw Error("文献与百科目前只有中文，其他语言可用 text 查原文");
      return p.kind === "lore"
        ? loreDocument(reader, p.target)
        : wikiEntry(reader, p.target);
    case "scene":
      return sceneRecords(reader, p.target, p.lang, p.offset);
    case "text":
      return text(reader, p.target, p.lang, p.offset);
  }
}
