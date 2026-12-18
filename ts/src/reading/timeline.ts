/**
 * Timeline of a story scope: the mission steps in their declared order with
 * the evidence that ties scenes to them, and the scenes of the scope that no
 * step accounts for.
 *
 * Three levels of evidence are kept apart:
 * - `refs`: a step's own condition, tracking or action names the scene.
 * - `candidates`: a level script of the step's scene or an NPC configuration
 *   names the scene. This is a lead, not a placement.
 * - `unplaced`: scenes that belong to the scope by name but to no step.
 */

import type { ReaderContext } from "./context.js";
import { MAIN_11 } from "./missions.js";
import { withExtras } from "./order.js";
import { openScene } from "./openers.js";
import { sceneMatches } from "./scopes.js";
import type { Evidence, LinkRow, Mission, Objective, Quest } from "./types.js";

export interface TimelineRow {
  offPath?: boolean;
  unresolvedOrder?: boolean;
  mission: string;
  title: string | null;
  quest: string;
  prev: string[];
  description: string | null;
  objectives: Objective[];
  refs: LinkRow[];
  candidates: Evidence[];
}

export interface Timeline {
  rows: TimelineRow[];
  unplaced: string[];
}

export interface ScenePreview {
  id: string;
  open: ReturnType<typeof openScene>;
  first?: string | null;
  status?: string;
  records?: number;
  links: Array<{ m: string; q: string; role: string; path: string }>;
}

export interface TimelinePage {
  scope: string;
  section: "primary" | "unplaced";
  total: number;
  primary: number;
  unplaced: number;
  next: number | null;
  notice: string;
  rows:
    | Array<TimelineRow & { scenes: ScenePreview[] }>
    | Array<ScenePreview & { evidence: Evidence[] }>;
}

export const TIMELINE_NOTICE =
  "仅按任务主路径排列。refs 是条件、追踪或动作引用。candidates 仅表示同关卡脚本含追踪坐标、事件区域覆盖追踪点或任务追踪同一 NPC，组内无序，可能重复，不保证触发。unplaced 收录未挂到本范围主路径的同前缀或关联资源。1.1 为人工圈定的九项任务及三个目标引用的子任务，正文取自构建快照。";

/** Missions of a story scope: the verified 1.1 list, or the one mission named. */
export function scopeMissions(ctx: ReaderContext, scope: string): Mission[] {
  return (scope === "1.1" ? [...MAIN_11] : [scope]).map((id) =>
    ctx.mission(id),
  );
}

// One timeline per reader and input, kept the way the reading assembly in
// `story.ts` keeps its itinerary: the timeline is a pure function of the
// immutable snapshot, the scope and `includeExtra`, and paging only slices
// it, so every page of a section can reuse one build. Only scopes that
// resolve (every mission present) are cached.
const timelineMemo = new WeakMap<ReaderContext, Map<string, Timeline>>();

/** Steps of the scope's missions and the scenes no step accounts for. */
export function timeline(
  ctx: ReaderContext,
  scope: string,
  includeExtra = false,
): Timeline {
  const input = JSON.stringify([scope, includeExtra]);
  let memo = timelineMemo.get(ctx);
  if (!memo) timelineMemo.set(ctx, (memo = new Map()));
  const hit = memo.get(input);
  if (hit) return hit;
  const built = buildTimeline(ctx, scope, includeExtra);
  memo.set(input, built);
  return built;
}

function buildTimeline(
  ctx: ReaderContext,
  scope: string,
  includeExtra: boolean,
): Timeline {
  const levels = ctx.levels();
  const missions = scopeMissions(ctx, scope);
  const rows: TimelineRow[] = missions.flatMap((m) =>
    (includeExtra ? withExtras(m.primary, m.extra) : m.primary).map(
      (q: Quest & { offPath?: boolean; unresolvedOrder?: boolean }) => ({
        offPath: q.offPath,
        unresolvedOrder: q.unresolvedOrder,
        mission: m.id,
        title: m.title,
        quest: q.id,
        prev: q.prev,
        description: q.desc,
        objectives: q.objectives,
        refs: q.refs,
        candidates: [],
      }),
    ),
  );
  const byQuest = new Map(rows.map((row) => [row.quest, row]));
  const inventory = new Set<string>();
  const placed = new Set<string>();
  for (const row of rows) {
    for (const r of row.refs) if (r.target === "records") placed.add(r.scene);
  }
  for (const m of missions) {
    // Scenes whose id, after its type prefix, starts with the mission id.
    const byName = ctx
      .namedScenes()
      .filter((scene) =>
        scene.slice(scene.indexOf("_") + 1).startsWith(`${m.id}_`),
      );
    for (const scene of byName) inventory.add(scene);
    for (const key of ctx.graphIds(`dlg_${m.id}_`)) inventory.add(key);
    for (const r of m.actions)
      if (r.target === "records") inventory.add(r.scene);
  }
  for (const [scene, refs] of levels.byScene) {
    if (ctx.isScriptFlagOnly(scene)) continue;
    const prefix = `${scene.split("_")[0]}_`;
    for (const ref of refs) {
      if (
        missions.some(
          (m) => m.id === ref.mission || scene.startsWith(prefix + m.id + "_"),
        )
      ) {
        inventory.add(scene);
      }
      for (const { q } of ref.anchors) {
        const row = byQuest.get(q);
        if (!row) continue;
        const foreign =
          ref.mission !== row.mission &&
          !sceneMatches(scene, row.mission) &&
          !row.refs.some((l) => l.scene === scene);
        if (foreign) continue;
        row.candidates.push(ref);
        placed.add(scene);
      }
    }
  }
  const unplaced = [...inventory].filter((k) => !placed.has(k)).sort();
  return { rows, unplaced };
}

function preview(ctx: ReaderContext, id: string, lang: string): ScenePreview {
  const base: ScenePreview = { id, open: openScene(ctx, id, lang), links: [] };
  if (ctx.isGraph(id)) {
    const first = ctx.records(id).find((r) => r.body)?.body ?? null;
    return { ...base, first: first?.slice(0, 100) ?? null };
  }
  const records = ctx.records(id);
  return {
    ...base,
    first: records[0]?.body?.slice(0, 100) ?? null,
    records: records.length,
  };
}

const linksOf = (ctx: ReaderContext, id: string) =>
  ctx.db
    .query<
      { m: string; q: string; role: string; path: string },
      [string]
    >("select m,q,role,path from links where scene=? order by m,q")
    .all(id);

/** One page of a timeline section. */
export function timelinePage(
  ctx: ReaderContext,
  scope: string,
  section: "primary" | "unplaced",
  offset = 0,
  limit = 5,
  lang = "CN",
): TimelinePage {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw Error("分页参数无效");
  }
  const { rows, unplaced } = timeline(ctx, scope);
  const total = section === "primary" ? rows.length : unplaced.length;
  return {
    scope,
    section,
    total,
    primary: rows.length,
    unplaced: unplaced.length,
    next: offset + limit < total ? offset + limit : null,
    notice: TIMELINE_NOTICE,
    rows:
      section === "primary"
        ? rows.slice(offset, offset + limit).map((row) => {
            const scenes = [
              ...new Set([
                ...row.refs
                  .filter((r) => r.target === "records")
                  .map((r) => r.scene),
                ...row.candidates.map((c) => c.id),
              ]),
            ];
            return {
              ...row,
              scenes: scenes.map((key) => ({
                ...preview(ctx, key, lang),
                links: linksOf(ctx, key),
              })),
            };
          })
        : unplaced.slice(offset, offset + limit).map((key) => ({
            ...preview(ctx, key, lang),
            links: linksOf(ctx, key),
            evidence: ctx.levels().byScene.get(key) ?? [],
          })),
  };
}
