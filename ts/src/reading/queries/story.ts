/**
 * What `ef_story` and `ef_timeline` answer with.
 *
 * Both tools resolve a target the same way (`resolveStory`). A target that
 * matches nothing, or several things, comes back as a choice with the call
 * for each option; nothing is read until the reader picks one. A target that
 * matches one scope is read through the shared paging, and every page ends
 * with the cursor that continues it.
 */

import { getCharacterInfo } from "../../data/characters.js";
import type { ReadingAccess } from "../access.js";
import { resolveStory } from "../discover.js";
import { renderScene, renderStory } from "../render.js";
import { dialogue } from "../storyDialog.js";
import {
  CursorError,
  READING_RULES,
  cursorOf,
  parseCursor,
  readThrough,
  readingBinding,
  type StoryPage,
} from "../story.js";
import type { StoryChoice, StoryRow } from "../storyRow.js";
import { timelinePage, type TimelinePage } from "../timeline.js";
import type { OpenTarget } from "../openers.js";

export type StoryKind = "main" | "invitation" | "mission" | "chat" | "scene";
/** Kinds that name a scope read through the assembler. */
export type ScopeKind = "main" | "invitation" | "mission";

/** Rows of a single-scene page. */
export const SCENE_ROWS = 20;
/** Maximal length of a chosen path. */
export const CHOICE_STEPS = 512;

export interface StoryParams {
  kind: StoryKind;
  target: string;
  cursor?: string;
  guide: boolean;
  appendix: boolean;
  choices: StoryChoice[];
  lang: string;
}

export interface StoryChoiceResult {
  snapshot: string | null;
  target: string;
  message: string;
  candidates: Array<Record<string, unknown> & { open: OpenTarget }>;
}

export interface StoryData extends StoryPage {
  snapshot: string | null;
  kind: StoryKind;
  target: string;
  lang: string;
  readingRules: number;
  /** The call that fetches the next page; present when more rows follow. */
  continue?: OpenTarget;
}

export type StoryResult =
  | { kind: "choice"; data: StoryChoiceResult }
  | { kind: "page"; data: StoryData; markdown: string };

export interface SceneData extends Record<string, unknown> {
  snapshot: string | null;
  kind: "chat" | "scene";
  target: string;
  lang: string;
  offset: number;
  total: number;
  rows: StoryRow[];
  next: string | null;
  continue?: OpenTarget;
}

export type SceneResult = { kind: "page"; data: SceneData; markdown: string };

/** Arguments to repeat on the next page, without the cursor. */
function storyArgs(p: StoryParams): Record<string, unknown> {
  return {
    kind: p.kind,
    target: p.target,
    ...(p.guide ? { guide: true } : {}),
    ...(p.appendix ? { appendix: true } : {}),
    ...(p.choices.length ? { choices: p.choices } : {}),
    ...(p.lang !== "CN" ? { lang: p.lang } : {}),
  };
}

/** Reject path shapes that no scene could use. */
export function checkChoices(choices: StoryChoice[]): void {
  for (const c of choices) {
    if (!!c.picks === !!c.via) throw Error("每个场景只传 picks 或 via 之一");
    if (
      c.picks &&
      (c.picks.length > CHOICE_STEPS ||
        c.picks.some((n) => !Number.isInteger(n) || n < 1))
    ) {
      throw Error("picks 必须是从 1 开始的整数序列");
    }
    if (c.via && c.via.some((v) => !v)) throw Error("via 需要后继节点 ID");
  }
}

function readScope(access: ReadingAccess, p: StoryParams): StoryResult {
  const reader = access.get();
  const character = p.kind === "invitation" ? characterNamed(p.target) : null;
  const resolution = resolveStory(
    reader,
    p.kind as ScopeKind,
    p.target,
    character,
  );
  if (!resolution.scopes.length || resolution.scopes.length > 1) {
    const message =
      resolution.scopes.length > 1
        ? `「${p.target}」匹配到多个任务，请选择一篇后用 mission 读取。`
        : resolution.message!;
    const candidates = resolution.scopes.length
      ? resolution.scopes.map((id) => ({
          id,
          title: reader.mission(id).title,
          open: {
            tool: "ef_story",
            arguments: { kind: "mission", target: id },
          },
        }))
      : resolution.candidates;
    return {
      kind: "choice",
      data: {
        snapshot: reader.snapshot,
        target: p.target,
        message,
        candidates: candidates as StoryChoiceResult["candidates"],
      },
    };
  }
  const scope = resolution.scopes[0]!;
  const page: StoryParams & { scope: string } = { ...p, scope };
  {
    const result = readThrough(
      reader,
      scope,
      p.cursor,
      p.choices,
      32,
      p.appendix,
      p.guide,
    );
    const data: StoryData = {
      snapshot: reader.snapshot,
      kind: p.kind,
      target: p.target,
      lang: p.lang,
      readingRules: READING_RULES,
      ...result,
      scope,
      continue: result.next
        ? {
            tool: "ef_story",
            arguments: { ...storyArgs(p), cursor: result.next },
          }
        : undefined,
    };
    return { kind: "page", data, markdown: renderStory(result, p.target) };
  }
}

function characterNamed(target: string): { id: string; name: string } | null {
  const info = getCharacterInfo(target);
  return info ? { id: info.id, name: getCharacterInfo(info.id)!.name } : null;
}

/** Read one page of a story. Throws a Chinese message for an invalid request. */
export function readStory(
  access: ReadingAccess,
  p: StoryParams,
): StoryResult | SceneResult {
  checkChoices(p.choices);
  if (p.kind === "chat" || p.kind === "scene") return readScene(access, p);
  if (p.lang !== "CN")
    throw Error("任务与通讯阅读目前只有中文，lang 仅用于 scene");
  return readScope(access, p);
}

/** One scene on its own: a dialogue tree along `via`, or a chat thread along `picks`. */
export function readScene(access: ReadingAccess, p: StoryParams): SceneResult {
  const reader = access.get();
  if (p.guide || p.appendix || p.choices.length > 1)
    throw Error("单场景只接受本场景路径，chat 用 picks，scene 用 via");
  const choice = p.choices[0];
  if (
    choice &&
    (choice.id !== p.target ||
      (p.kind === "chat" ? !!choice.via : !!choice.picks))
  ) {
    throw Error("单场景只接受本场景路径，chat 用 picks，scene 用 via");
  }
  if (p.kind === "chat" && p.lang !== "CN") throw Error("通讯阅读只有中文");
  const reading = dialogue(reader, p.target, choice, p.lang);
  const lines = reading.lines;
  const binding = readingBinding(
    reader.snapshot,
    p.kind,
    p.target,
    p.lang,
    p.choices,
    lines,
  );
  let offset = 0;
  if (p.cursor !== undefined) {
    const parsed = parseCursor(p.cursor, reader.snapshot);
    if (parsed.binding !== binding) {
      throw new CursorError("续读位置所属的场景、语言或路径已改变", "binding");
    }
    if (lines.length && parsed.offset >= lines.length)
      throw new CursorError("无效页码", "position");
    offset = parsed.offset;
  }
  const rows = lines.slice(offset, offset + SCENE_ROWS);
  const next =
    offset + SCENE_ROWS < lines.length
      ? cursorOf(reader.snapshot, binding, offset + SCENE_ROWS)
      : null;
  const { lines: _lines, ...meta } = reading;
  const data: SceneData = {
    snapshot: reader.snapshot,
    kind: p.kind as "chat" | "scene",
    target: p.target,
    lang: p.lang,
    ...meta,
    offset,
    total: lines.length,
    rows,
    next,
    continue: next
      ? { tool: "ef_story", arguments: { ...storyArgs(p), cursor: next } }
      : undefined,
  };
  const title = p.kind === "chat" ? `通讯 ${p.target}` : `对话 ${p.target}`;
  return {
    kind: "page",
    data,
    markdown: renderScene(rows, title, offset, lines.length),
  };
}

export interface TimelineParams {
  kind: ScopeKind;
  target: string;
  section: "primary" | "unplaced";
  offset: number;
}

export interface TimelineChoice {
  snapshot: string | null;
  target: string;
  message: string;
  candidates: StoryChoiceResult["candidates"];
}

export interface TimelineData extends TimelinePage {
  snapshot: string | null;
  kind: ScopeKind;
  target: string;
  continue?: OpenTarget;
}

export type TimelineResult =
  | { kind: "choice"; data: TimelineChoice }
  | { kind: "page"; data: TimelineData };

/** One page of a scope's timeline. */
export function readTimeline(
  access: ReadingAccess,
  p: TimelineParams,
): TimelineResult {
  const reader = access.get();
  const character = p.kind === "invitation" ? characterNamed(p.target) : null;
  const resolution = resolveStory(reader, p.kind, p.target, character);
  if (resolution.scopes.length !== 1) {
    const message =
      resolution.scopes.length > 1
        ? `「${p.target}」匹配到多个任务，请选择一篇后用 mission 查看。`
        : resolution.message!;
    const candidates = resolution.scopes.length
      ? resolution.scopes.map((id) => ({
          id,
          title: reader.mission(id).title,
          open: {
            tool: "ef_timeline",
            arguments: { kind: "mission", target: id },
          },
        }))
      : resolution.candidates;
    return {
      kind: "choice",
      data: {
        snapshot: reader.snapshot,
        target: p.target,
        message,
        candidates: candidates as TimelineChoice["candidates"],
      },
    };
  }
  const scope = resolution.scopes[0]!;
  const limit = p.section === "primary" ? 5 : 20;
  const page = timelinePage(reader, scope, p.section, p.offset, limit);
  const next = page.next;
  return {
    kind: "page",
    data: {
      snapshot: reader.snapshot,
      kind: p.kind,
      target: p.target,
      ...page,
      scope,
      continue:
        next !== null
          ? {
              tool: "ef_timeline",
              arguments: {
                kind: p.kind,
                target: p.target,
                section: p.section,
                offset: next,
              },
            }
          : undefined,
    },
  };
}
