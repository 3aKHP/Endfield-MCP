/**
 * Reading one scene along one chosen path.
 *
 * Three kinds of scene exist. A dialogue tree plays along `via` (successor
 * node ids); when several entries are possible and exactly one of them has
 * timed lines, that entry is preferred and the others are named. A chat
 * thread reads along `picks` and, when no path is given, follows a chain of
 * single choices by itself. Anything else is a list of source records.
 */

import type { ReaderContext } from "./context.js";
import { playback } from "./dialog/playback.js";
import { readChat } from "./sns.js";
import type { StoryChoice, StoryRow } from "./storyRow.js";
import type { SnsChat, SnsChoice } from "./types.js";

export interface SceneReading {
  lines: StoryRow[];
  status: string;
  /** Candidate successors where the reading stopped: node ids or chat choices. */
  choices?: Array<string | SnsChoice>;
  via?: string[];
  preferred?: { via: string[]; alternatives: string[] };
  gaps?: string[];
  detached?: number;
  picks?: number[];
  at?: string | number;
}

/** A dialogue tree stops here when the reader names no successor. */
const MAX_AUTO_PICKS = 512;

function playTree(
  ctx: ReaderContext,
  id: string,
  choice: StoryChoice | undefined,
  lang: string,
): SceneReading {
  if (choice?.picks) throw Error("普通对话请用 via");
  let result = playback(ctx, id, choice?.via, lang);
  let preferred: SceneReading["preferred"];
  // No path given and nothing read before a fork: prefer the one entry that
  // has timed lines, and keep the others as named alternatives.
  if (!choice && !result.steps.length && result.status === "fork") {
    const variants = result.candidates.map((c) => ({
      id: c.id,
      path: playback(ctx, id, [c.id], lang),
    }));
    const timed = variants.filter((v) =>
      v.path.steps.some((n) => n.cinematic && n.lines.length),
    );
    if (timed.length === 1) {
      preferred = {
        via: [timed[0]!.id],
        alternatives: variants.filter((v) => v !== timed[0]).map((v) => v.id),
      };
      result = timed[0]!.path;
    }
  }
  const lines: StoryRow[] = result.steps.flatMap((n) => [
    ...n.lines.map(
      (l): StoryRow => ({
        kind: "line",
        at: n.id,
        cinematic: n.cinematic,
        start: n.start,
        end: n.end,
        src: l.src,
        k: l.k,
        actor: l.actor,
        body: l.body,
        ...(l.missing ? { missing: l.missing } : {}),
      }),
    ),
    ...n.options.map(
      (l): StoryRow => ({
        kind: "line",
        at: n.id,
        cinematic: n.cinematic,
        start: n.start,
        end: n.end,
        src: l.src,
        k: l.k,
        option: true,
        body: l.body,
        ...(l.missing ? { missing: l.missing } : {}),
      }),
    ),
  ]);
  return {
    lines,
    via: preferred?.via ?? choice?.via ?? [],
    preferred,
    gaps: result.gaps,
    status: result.status,
    choices: result.candidates.map((n) => n.id),
    detached: result.detached.length,
  };
}

function chatOf(ctx: ReaderContext, id: string): SnsChat {
  const row = ctx.db
    .query<{ data: string }, [string]>("select data from sns where id=?")
    .get(id);
  const chat = row ? (JSON.parse(row.data) as Partial<SnsChat> | null) : null;
  if (!chat?.nodes || !chat.start) throw Error(`未收录通讯 ${id}`);
  return chat as SnsChat;
}

function readThread(
  ctx: ReaderContext,
  id: string,
  choice: StoryChoice | undefined,
): SceneReading {
  if (choice?.via) throw Error("SNS 请用 picks");
  const picks = [...(choice?.picks ?? [])];
  let result = readChat(id, chatOf(ctx, id), picks);
  while (
    !choice &&
    result.status === "choose" &&
    result.choices!.length === 1 &&
    picks.length < MAX_AUTO_PICKS
  ) {
    picks.push(1);
    result = readChat(id, chatOf(ctx, id), picks);
  }
  return {
    lines: result.lines.map((line): StoryRow => ({ kind: "line", ...line })),
    picks,
    status: result.status,
    choices: result.choices,
    at: result.at,
  };
}

/** Read one scene along the chosen path; throws when the path does not apply. */
export function dialogue(
  ctx: ReaderContext,
  id: string,
  choice?: StoryChoice,
  lang = "CN",
): SceneReading {
  if (ctx.isGraph(id)) return playTree(ctx, id, choice, lang);
  if (id.startsWith("sns_")) return readThread(ctx, id, choice);
  if (choice) throw Error(`该资料没有可选路径 ${id}`);
  const lines = ctx.records(id, lang);
  const rows = lines.map(
    (row): StoryRow => ({ ...row, kind: "line", sourceKind: row.kind }),
  );
  return { lines: rows, status: lines.length ? "records" : "missing" };
}

/** Identity of a line across paths: its source record, its selection or its node. */
export function lineIdentity(line: StoryRow): string {
  if (typeof line.src === "string" && line.src) return line.src;
  if (typeof line.selection === "string") return line.selection;
  return `at:${String(line.at)}`;
}

/**
 * Text that only other paths of the same scene reach. Every decision is
 * expanded once and rejoined text is shown once. Each extra line carries the
 * path that reaches it, which is a witness and not a guessed choice.
 */
export function otherReadings(
  ctx: ReaderContext,
  id: string,
  primary: StoryRow[],
): StoryRow[] {
  const queue: StoryChoice[] = [{ id }];
  const expanded = new Set<string>();
  const rows: StoryRow[] = [];
  const seen = new Set(primary.map(lineIdentity));
  while (queue.length) {
    const choice = queue.shift()!;
    const result = dialogue(ctx, id, choice);
    for (const line of result.lines) {
      const key = lineIdentity(line);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        ...line,
        kind: "alternative" as const,
        scene: id,
        via: choice.via,
        picks: choice.picks,
      });
    }
    if (result.status === "fork") {
      for (const node of result.choices as string[]) {
        if (expanded.has(node)) continue;
        expanded.add(node);
        queue.push({ id, via: [...(choice.via ?? []), node] });
      }
    } else if (
      result.status === "choose" &&
      result.at !== undefined &&
      !expanded.has(String(result.at))
    ) {
      expanded.add(String(result.at));
      for (let i = 1; i <= (result.choices?.length ?? 0); i++) {
        queue.push({ id, picks: [...(choice.picks ?? []), i] });
      }
    }
  }
  if (ctx.isGraph(id)) {
    // Source records of the tree that no path reached: kept apart from the reading.
    for (const row of ctx.records(id)) {
      if ((row.kind === "dlg" || row.kind === "option") && !seen.has(row.src)) {
        rows.push({ ...row, kind: "unmapped" as const, sourceKind: row.kind });
      }
    }
  }
  return rows;
}
