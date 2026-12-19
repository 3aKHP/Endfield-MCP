/**
 * Playback of one dialogue tree: the walk of `route.ts` with text attached.
 *
 * Lines and options are resolved through the localization table. A cinematic
 * node has no text of its own; its lines and option timings come from an
 * actor track. When the track is missing, ambiguous or incomplete the node is
 * kept as it is and the gap is reported. Steps are in playback order inside
 * one tree, which says nothing about when the tree plays in a mission.
 */

import type { Database } from "bun:sqlite";
import type { OriginRow, Track } from "../types.js";
import { route, type Graph, type GraphNode, type Walk } from "./route.js";

/** A line or option of a step. `missing` names a key the snapshot has no text for. */
export interface DialogText {
  key: string;
  src: string;
  k: string | null;
  actor: string;
  body: string | null;
  missing?: string;
}

export interface PlaybackStep {
  id: string;
  kind: string;
  cinematic?: string;
  content?: string;
  auxiliary: string[];
  lines: DialogText[];
  options: DialogText[];
  start?: number;
  end?: number;
  offset?: number;
  uid?: string;
  /** Actor track the timings came from. */
  track?: string;
}

export interface ScriptLocation {
  file: string;
  pos: number;
  poolIndex: number;
}

export interface Playback extends Omit<Walk, "steps" | "candidates"> {
  id: string;
  lang: string;
  path: string;
  file: string;
  locations: ScriptLocation[];
  /** Missions and steps that name this tree. */
  links: Array<{ m: string; q: string; role: string; path: string }>;
  steps: PlaybackStep[];
  /** Entry or successor nodes the walk stopped at. */
  candidates: GraphNode[];
  /** Cinematic tracks or 2D text blocks that could not be resolved. */
  gaps: string[];
}

export interface DialogContext {
  db: Database;
  /** Records of a scene in one language. */
  records: (scene: string, lang: string) => OriginRow[];
  /** Dialogue lines and options of one language keyed by source (cached). */
  textIndex: (lang: string) => Map<string, OriginRow>;
  /** Actor track by name, when it is present and unambiguous. */
  track: (name: string) => Track | undefined;
}

/** Every tree id that starts with `prefix`. */
export function graphIds(db: Database, prefix: string): string[] {
  return db
    .query<{ id: string }, [string, string]>(
      "select id from graph where substr(id,1,length(?))=? order by id",
    )
    .all(prefix, prefix)
    .map(({ id }) => id);
}

export function hasGraph(db: Database, id: string): boolean {
  return !!db.query("select 1 from graph where id=?").get(id);
}

/** Level scripts that contain the tree id as a string constant. */
export function scriptLocations(db: Database, id: string): ScriptLocation[] {
  return db
    .query<
      ScriptLocation,
      [string]
    >("select file,pos,poolIndex from script where id=? order by file,pos")
    .all(id);
}

/**
 * Dialogue lines and options of one language keyed by source. Expensive to
 * build; callers cache it per language.
 */
export function textIndex(db: Database, lang: string): Map<string, OriginRow> {
  return new Map(
    db
      .query<OriginRow, [string]>(
        "select o.*,w.body from origin o left join words w on w.k=o.k and w.lang=? where o.kind in ('dlg','option')",
      )
      .all(lang)
      .map((row) => [row.src, row]),
  );
}

const prefixOf = (option: boolean): string =>
  option ? "DialogOptionTable/" : "DialogTextTable/";

/** A line or option with its text, or with the key it is missing under. */
function textOf(
  index: Map<string, OriginRow>,
  key: string,
  option: boolean,
): DialogText {
  const hit = index.get(prefixOf(option) + key);
  return hit
    ? { key, src: hit.src, k: hit.k, actor: hit.actor, body: hit.body }
    : {
        key,
        src: prefixOf(option) + key,
        k: null,
        actor: "",
        body: null,
        missing: key,
      };
}

/** Timed lines and options of an actor track, in playback order. */
interface TimedEntry {
  start: number;
  end: number;
  offset?: number;
  uid?: string;
  lines: DialogText[];
  options: DialogText[];
}

function timedEntries(
  track: Track,
  text: (key: string, option: boolean) => DialogText,
): TimedEntry[] {
  return [
    ...track.clips.map((c) => ({
      start: c.start,
      end: c.end,
      offset: c.offset,
      lines: [text(c.key, false)],
      options: [] as DialogText[],
    })),
    ...track.timed.map((o) => ({
      start: o.start,
      end: o.start + o.duration,
      uid: o.uid,
      lines: [] as DialogText[],
      options: o.values.map((k) => text(k, true)),
    })),
  ].sort((a, b) => a.start - b.start);
}

/** Whether an actor track is complete enough to time its cinematic node. */
function trackComplete(track: Track): boolean {
  return (
    track.clips.length > 0 &&
    !track.unmatched &&
    track.optionCount === track.timed.flatMap((o) => o.values).length
  );
}

/** One walked node as a step, with cinematic timings expanded. */
function expand(
  ctx: DialogContext,
  n: GraphNode & { auxiliary: string[] },
  text: (key: string, option: boolean) => DialogText,
  lang: string,
  gaps: string[],
): PlaybackStep[] {
  const step: PlaybackStep = {
    ...n,
    lines: n.lines.map((k) => text(k, false)),
    options: n.options.map((k) => text(k, true)),
  };
  if (n.content) {
    // 2D text shown with the node: title first, then the body.
    const content = ctx
      .records(`table/Dialog2DTextTable/${n.content}`, lang)
      .sort(
        (a, b) =>
          Number(b.src.endsWith("Title")) - Number(a.src.endsWith("Title")),
      );
    if (!content.length) gaps.push(n.content);
    step.lines.unshift(
      ...content.map(
        (row): DialogText => ({
          key: "",
          src: row.src,
          k: row.k,
          actor: row.actor,
          body: row.body,
        }),
      ),
    );
  }
  if (n.kind !== "DialogTreeCinematicNode") return [step];
  const track = n.cinematic ? ctx.track(n.cinematic) : undefined;
  if (!track || track.ambiguous) gaps.push(n.cinematic ?? n.id);
  if (!track || track.ambiguous || !trackComplete(track)) return [step];
  const entries = timedEntries(track, text);
  // Keep the node itself when it carries text outside the timed track.
  const own = !entries.length || step.lines.length || step.options.length;
  return [
    ...(own ? [step] : []),
    ...entries.map((e) => ({ ...step, ...e, track: track.path })),
  ];
}

/** Play one tree along `via`. Throws when the snapshot has no usable tree. */
export function playback(
  ctx: DialogContext,
  id: string,
  via: string[] = [],
  lang = "CN",
): Playback {
  const row = ctx.db
    .query<
      { path: string; file: string; data: string },
      [string]
    >("select path,file,data from graph where id=?")
    .get(id);
  if (!row) throw Error("无可用对话图，请按来源查看表格记录");
  const graph = JSON.parse(row.data) as Graph;
  const walk = route(graph, via);
  const index = ctx.textIndex(lang);
  const text = (key: string, option: boolean): DialogText =>
    textOf(index, key, option);
  const gaps: string[] = [];
  const steps = walk.steps.flatMap((n) => expand(ctx, n, text, lang, gaps));
  const node = (k: string): GraphNode | undefined =>
    graph.nodes.find((n) => n.id === k);
  return {
    ...walk,
    gaps,
    id,
    lang,
    path: row.path,
    file: row.file,
    locations: scriptLocations(ctx.db, id),
    links: ctx.db
      .query<
        { m: string; q: string; role: string; path: string },
        [string]
      >("select m,q,role,path from links where scene=? order by m,q")
      .all(id),
    steps,
    candidates: walk.candidates.flatMap((k) => node(k) ?? []),
  };
}
