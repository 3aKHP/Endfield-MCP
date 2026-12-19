/**
 * Catalogs: what there is to read, and how to open it.
 *
 * Every row carries the call that opens it or descends one level. Missions
 * can be found by words (`discover`); the story scopes list what is verified,
 * what is only a candidate and what is missing; characters, chat threads,
 * lore documents and encyclopedia entries are browsed by level.
 */

import { listCharacters } from "../../data/characters.js";
import * as lore from "../../data/worldview.js";
import type { ReadingAccess } from "../access.js";
import { discover } from "../discover.js";
import {
  invitationScopes,
  mainScopes,
  type ScopeEntry,
} from "../scopeCatalog.js";
import { storyCall, type OpenTarget } from "../openers.js";
import { CATALOG_PER_PAGE, continuation, slice, type Page } from "./page.js";

export const CATALOG_SCOPES = [
  "mission",
  "character",
  "chat",
  "lore",
  "wiki",
  "main",
  "invitation",
] as const;
export type CatalogScope = (typeof CATALOG_SCOPES)[number];
/** Scopes that descend through a `parent`. */
export const HIERARCHICAL: readonly CatalogScope[] = ["lore", "wiki"];

export interface CatalogParams {
  scope: CatalogScope;
  parent?: string;
  query?: string;
  offset: number;
}

type Row = Record<string, unknown> & { open: OpenTarget };

export interface CatalogResult extends Page<Row> {
  scope: CatalogScope;
  parent: string | null;
  /** What the next level is, so a reader knows whether to descend or to read. */
  level?: string;
  hint?: string;
}

const call = (arguments_: Record<string, unknown>): OpenTarget => ({
  tool: "ef_catalog",
  arguments: arguments_,
});

function missions(
  reader: ReturnType<ReadingAccess["get"]>,
  query?: string,
): Row[] {
  if (query) {
    return discover(reader, query).map((d) => ({ ...d, open: d.open }));
  }
  return reader.missions().map((id) => {
    const m = reader.mission(id);
    return {
      id,
      title: m.title,
      type: m.type,
      character: m.character,
      open: storyCall("mission", id),
    };
  });
}

function characters(query?: string): Row[] {
  const needle = query?.trim().toLowerCase();
  return listCharacters()
    .map((c) => ({
      ...c,
      open: { tool: "ef_character", arguments: { name: c.id, section: "basic" } },
    }))
    .filter(
      (c) =>
        !needle ||
        Object.values(c).some(
          (v) => typeof v === "string" && v.toLowerCase().includes(needle!),
        ),
    );
}

function chats(
  reader: ReturnType<ReadingAccess["get"]>,
  query?: string,
): Row[] {
  return reader.db
    .query<{ id: string }, []>("select id from sns order by id")
    .all()
    .map(({ id }) => id)
    .filter((id) => !query || id.includes(query))
    .map((id) => ({ id, open: storyCall("chat", id) }));
}

const itemsOf = (
  items: Array<{ itemId: string; title: string; type: string }>,
): Row[] =>
  items.map(({ itemId, title, type }) => ({
    itemId,
    title,
    type,
    open: { tool: "ef_document", arguments: { kind: "lore", target: itemId } },
  }));

function loreLevel(
  parent?: string,
  query?: string,
): { rows: Row[]; level: string; hint?: string } {
  const categories = lore.listLoreCategories();
  if (!parent) {
    return {
      level: "category",
      rows: categories.map((c) => ({
        ...c,
        open: call({ scope: "lore", parent: c.categoryId }),
      })),
      hint: "先选分类，再用 parent 传分类或分组 ID 逐级浏览。",
    };
  }
  if (categories.some((c) => c.categoryId === parent)) {
    return {
      level: "group",
      rows: lore.listLoreGroups(parent).map((g) => ({
        ...g,
        open: call({ scope: "lore", parent: g.firstLvId }),
      })),
    };
  }
  const items = itemsOf(lore.listItemsByGroup(parent));
  return {
    level: "item",
    rows: items.filter((i) => !query || JSON.stringify(i).includes(query!)),
  };
}

function wikiLevel(
  parent?: string,
  query?: string,
): { rows: Row[]; level: string; hint?: string } {
  const categories = lore.listWikiCategories();
  if (!parent) {
    return {
      level: "category",
      rows: categories.map((c) => ({
        ...c,
        open: call({ scope: "wiki", parent: c.categoryId }),
      })),
      hint: "先选分类，再用 parent 传分类或分组 ID 逐级浏览。",
    };
  }
  if (categories.some((c) => c.categoryId === parent)) {
    return {
      level: "group",
      rows: lore.listWikiGroups(parent).map((g) => ({
        ...g,
        open: call({ scope: "wiki", parent: g.groupId }),
      })),
    };
  }
  const entries = entriesOf(parent);
  return {
    level: "entry",
    rows: entries.filter((e) => !query || JSON.stringify(e).includes(query!)),
  };
}

/** Encyclopedia entry ids of one group. */
function entriesOf(groupId: string): Row[] {
  return lore.wikiEntriesInGroup(groupId).map((entryId) => ({
    entryId,
    open: {
      tool: "ef_document",
      arguments: { kind: "wiki", target: entryId },
    },
  }));
}

const scopesOf = (entries: ScopeEntry[]): Row[] =>
  entries.map((entry) => ({ ...entry }));

function invitations(
  reader: ReturnType<ReadingAccess["get"]>,
  query?: string,
): { rows: Row[]; hint: string | undefined } {
  if (!query) {
    return {
      rows: scopesOf(invitationScopes(reader, null)),
      hint: "这里只列出已核定的邀约。用 query 传干员名可查看该角色已核定、候选和缺失的范围。",
    };
  }
  const info = characters(query)[0];
  const who = info ? { id: String(info.id), name: String(info.name) } : null;
  if (!who) {
    return {
      rows: [],
      hint: `未找到名为「${query}」的干员，请用 ef_catalog 的 character 范围查询。`,
    };
  }
  return { rows: scopesOf(invitationScopes(reader, who)), hint: undefined };
}

/** One page of a catalog. Throws a Chinese message for an invalid request. */
export function catalog(
  access: ReadingAccess,
  p: CatalogParams,
): CatalogResult {
  if (p.parent !== undefined && !HIERARCHICAL.includes(p.scope))
    throw Error("只有 lore 和 wiki 支持 parent");
  if (p.parent !== undefined && !p.parent.trim())
    throw Error("parent 不能为空");
  if (p.query !== undefined && !p.query.trim())
    throw Error("query 不能为空");
  const reader = access.get();
  let rows: Row[];
  let level: string | undefined;
  let hint: string | undefined;
  switch (p.scope) {
    case "mission":
      rows = missions(reader, p.query);
      hint = p.query
        ? undefined
        : "用 query 传任务名、说明中的短语、角色邀约问题或主线问题（如「1.1主线」）可定位任务。";
      break;
    case "character":
      rows = characters(p.query);
      break;
    case "chat":
      rows = chats(reader, p.query);
      break;
    case "lore":
      ({ rows, level, hint } = loreLevel(p.parent, p.query));
      break;
    case "wiki":
      ({ rows, level, hint } = wikiLevel(p.parent, p.query));
      break;
    case "main":
      rows = scopesOf(mainScopes(reader));
      break;
    case "invitation":
      ({ rows, hint } = invitations(reader, p.query));
      break;
  }
  return {
    snapshot: reader.snapshot,
    scope: p.scope,
    parent: p.parent ?? null,
    level,
    hint,
    ...slice(rows, p.offset, CATALOG_PER_PAGE),
    continue: continuation(
      "ef_catalog",
      {
        scope: p.scope,
        ...(p.parent !== undefined ? { parent: p.parent } : {}),
        ...(p.query !== undefined ? { query: p.query } : {}),
      },
      rows.length > p.offset + CATALOG_PER_PAGE
        ? p.offset + CATALOG_PER_PAGE
        : null,
    ),
  };
}
