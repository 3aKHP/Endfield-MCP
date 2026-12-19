/**
 * Character queries: basic facts, archive entries, voice lines and the
 * stories a character is tied to.
 *
 * Archive entries and voice lines are read from the snapshot's sources, so
 * each keeps its position and its source record. The unlock condition is
 * reported as the game data stores it: type 0 means no further condition;
 * the meaning of the other types is not recorded in the data and is said so.
 */

import { getCharacterInfo } from "../../data/characters.js";
import type { Language } from "../../data/languages.js";
import { resolveCharacterEntry } from "../../data/characterTable.js";
import type { ReadingAccess } from "../access.js";
import { storyCall, type OpenTarget } from "../openers.js";
import { invitationScopes } from "../scopeCatalog.js";
import type { OriginRow } from "../types.js";
import { continuation, slice, type Page } from "./page.js";

export const VOICES_PER_PAGE = 15;
export const ARCHIVES_PER_PAGE = 4;
export const STORIES_PER_PAGE = 20;

export const CHARACTER_SECTIONS = [
  "basic",
  "archives",
  "voices",
  "stories",
] as const;
export type CharacterSection = (typeof CHARACTER_SECTIONS)[number];

export interface ProfileItem {
  [field: string]: unknown;
  position: number;
  title?: OriginRow;
  text?: OriginRow;
  /** Unlock condition as stored by the game data. */
  unlockType: number;
  unlockValue: number;
  recordId: string;
  /** What can be said about the unlock condition from the data alone. */
  condition: string;
  /** Source search uses to find this entry. */
  src: string;
}

type Row = Record<string, unknown> & { open?: OpenTarget };

export interface CharacterResult extends Page<Row> {
  [extra: string]: unknown;
  snapshot: string | null;
  kind: CharacterSection;
  id: string;
  lang: Language;
}

function conditionOf(type: unknown, value: unknown): string {
  if (type === 0) return "默认解锁";
  return `需要满足游戏内条件（unlockType=${String(type)}，unlockValue=${String(value)}；该类型的含义未在资料中核实）`;
}

/** Archive entries or voice lines with their unlock conditions. */
function profileItems(
  reader: ReturnType<ReadingAccess["get"]>,
  id: string,
  kind: "archive" | "voice",
  lang: Language,
): ProfileItem[] {
  const resolved = resolveCharacterEntry(id, lang);
  if (!resolved) return [];
  const entry = resolved.entry;
  const raw = (kind === "voice" ? entry.profileVoice : entry.profileRecord) as
    | Array<Record<string, unknown>>
    | undefined;
  return reader.profile(id, kind, lang).rows.map((row) => {
    const item = raw?.[row.position - 1] ?? {};
    return {
      ...row,
      unlockType: Number(item.unlockType ?? 0),
      unlockValue: Number(item.unlockValue ?? 0),
      recordId: String(item.recordID ?? item.voId ?? ""),
      condition: conditionOf(item.unlockType ?? 0, item.unlockValue ?? 0),
      src: row.text?.src ?? row.title?.src ?? "",
    };
  });
}

function basic(
  reader: ReturnType<ReadingAccess["get"]>,
  id: string,
  lang: Language,
): CharacterResult {
  const info = getCharacterInfo(id, lang)!;
  const open = (section: "archives" | "voices" | "stories"): OpenTarget => ({
    tool: "ef_character",
    arguments: { name: id, section, lang },
  });
  return {
    snapshot: reader.snapshot,
    kind: "basic",
    id,
    lang,
    offset: 0,
    total: 1,
    next: null,
    rows: [
      {
        ...info,
        open: open("archives"),
        also: [open("voices"), open("stories")],
      },
    ],
  };
}

function stories(
  reader: ReturnType<ReadingAccess["get"]>,
  id: string,
  lang: Language,
  offset: number,
): CharacterResult {
  const cnName = getCharacterInfo(id)!.name;
  const merged = new Map<string, Row>();
  // A mission that names the character only mentions it; that proves nothing about appearances.
  for (const hit of [
    ...reader.findMissions(id),
    ...reader.findMissions(cnName),
  ]) {
    merged.set(hit.id, {
      ...hit,
      characterField: hit.character === id,
      open: storyCall("mission", hit.id),
    });
  }
  const rows = [...merged.values()].sort((a, b) =>
    String(a.id).localeCompare(String(b.id)),
  );
  const args = { name: id, section: "stories", lang };
  return {
    snapshot: reader.snapshot,
    kind: "stories",
    id,
    lang,
    ...slice(rows, offset, STORIES_PER_PAGE),
    invitations: invitationScopes(reader, { id, name: cnName }),
    note: "这里列出文字中提到该干员的任务。characterField 为 true 表示任务的角色字段指向该干员，其余只证明任务文字提到了这个名字。",
    continue: continuation(
      "ef_character",
      args,
      rows.length > offset + STORIES_PER_PAGE
        ? offset + STORIES_PER_PAGE
        : null,
    ),
  };
}

/** One section of a character. Throws a Chinese message when nothing matches. */
export function characterSection(
  access: ReadingAccess,
  p: {
    name: string;
    section: CharacterSection;
    lang: Language;
    offset: number;
  },
): CharacterResult {
  const info = getCharacterInfo(p.name, p.lang);
  if (!info) throw Error("未找到干员，请用 ef_catalog 的 character 范围查询");
  const reader = access.get();
  if (p.section === "basic") return basic(reader, info.id, p.lang);
  if (p.section === "stories")
    return stories(reader, info.id, p.lang, p.offset);
  const kind = p.section === "voices" ? "voice" : "archive";
  const rows = profileItems(reader, info.id, kind, p.lang);
  const limit = p.section === "voices" ? VOICES_PER_PAGE : ARCHIVES_PER_PAGE;
  const args = { name: info.id, section: p.section, lang: p.lang };
  return {
    snapshot: reader.snapshot,
    kind: p.section,
    id: info.id,
    lang: p.lang,
    ...slice(rows, p.offset, limit),
    continue: continuation(
      "ef_character",
      args,
      rows.length > p.offset + limit ? p.offset + limit : null,
    ),
  };
}
