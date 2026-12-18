/**
 * Assembly of a story reading: the itinerary of one scope under one set of
 * options, as a flat list of rows.
 *
 * The reading is an itinerary of evidence groups. Each mission step comes
 * with the scenes it references directly, then the scenes that only level or
 * NPC evidence ties to it (candidates). Scenes tied to several steps form an
 * ambiguous group, and scenes of the scope that no step accounts for come
 * last. A scene is read once and lists every step it is tied to.
 *
 * Nothing here orders siblings. Only a single, non-branching chain of script
 * actions between two scenes yields a `scriptAfter` lead, and conflicting
 * leads leave the listing order untouched.
 */

import type { ReaderContext } from "./context.js";
import { guideNote } from "./guide.js";
import { linearLinks } from "./levels.js";
import { partialOrder } from "./order.js";
import { CHILD_MISSIONS } from "./scopes.js";
import { dialogue, otherReadings } from "./storyDialog.js";
import type { StoryChoice, StoryRow } from "./storyRow.js";
import { timeline, type TimelineRow } from "./timeline.js";

type Section = "direct" | "candidate" | "ambiguous" | "unplaced";
type Note = ReturnType<typeof guideNote>;

/** A scene of the scope and how the steps tie it in. */
export interface Placement {
  id: string;
  section: Section;
  links: Array<{ quest: string; roles: string[] }>;
  note?: Note;
}

export interface Assembled {
  rows: StoryRow[];
  /** Scenes whose reading is incomplete or needs a check. */
  pending: string[];
  counts: Record<Section, number>;
  steps: number;
}

interface Step extends TimelineRow {
  group?: string;
}

/** Steps of the scope, with reviewed sub-missions expanded under their step. */
function scopeSteps(
  ctx: ReaderContext,
  scope: string,
): { steps: Step[]; unplaced: string[] } {
  const root = timeline(ctx, scope, true);
  const unplaced = new Set(root.unplaced);
  const steps: Step[] = [];
  for (const q of root.rows) {
    steps.push(q);
    const children = CHILD_MISSIONS.get(q.quest);
    if (!children) continue;
    // Curated scope: each sub-mission must be named by an objective.
    // A mission-state check can also be a prerequisite, so a name match
    // alone never expands a sub-mission.
    const named = children.every((child) =>
      q.refs.some(
        (r) =>
          r.target === "mission" &&
          r.scene === child &&
          r.path.includes("/objectiveList/"),
      ),
    );
    if (!named) throw Error("子任务引用已改变");
    for (const child of children) {
      const sub = timeline(ctx, child, true);
      for (const k of sub.unplaced) unplaced.add(k);
      steps.push(...sub.rows.map((r) => ({ ...r, group: q.quest })));
    }
  }
  return { steps, unplaced: [...unplaced] };
}

function place(steps: Step[], unplaced: string[], guide: boolean): Placement[] {
  const inventory = new Set(unplaced);
  const matches = new Map<string, Map<string, Set<string>>>();
  for (const q of steps) {
    const mark = (scene: string, role: string): void => {
      inventory.add(scene);
      const byQuest = matches.get(scene) ?? new Map<string, Set<string>>();
      const roles = byQuest.get(q.quest) ?? new Set<string>();
      roles.add(role);
      byQuest.set(q.quest, roles);
      matches.set(scene, byQuest);
    };
    for (const r of q.refs) if (r.target === "records") mark(r.scene, r.role);
    for (const r of q.candidates) mark(r.id, "candidate");
  }
  return [...inventory].sort().map((key): Placement => {
    const byQuest = matches.get(key);
    const links = byQuest
      ? [...byQuest].map(([quest, roles]) => ({ quest, roles: [...roles] }))
      : [];
    const direct = links.filter((l) => l.roles.some((r) => r !== "candidate"));
    const targets = direct.length ? direct : links;
    const section: Section = !targets.length
      ? "unplaced"
      : targets.length > 1
        ? "ambiguous"
        : direct.length
          ? "direct"
          : "candidate";
    // Notes are suggestions: they only apply to scenes outside the direct references.
    const suggestion =
      guide && section !== "direct" ? guideNote(key) : undefined;
    const note =
      suggestion && steps.some((q) => q.quest === suggestion.quest)
        ? suggestion
        : undefined;
    return { id: key, section, links, note };
  });
}

/** The group a scene is read in: its curated note, its one direct step, its one lead, or its section. */
function groupOf(p: Placement): string {
  if (p.note) return p.note.quest;
  const direct = p.links.filter((l) => l.roles.some((r) => r !== "candidate"));
  const targets = direct.length ? direct : p.links;
  return targets.length === 1 ? targets[0]!.quest : p.section;
}

const SETTLED = new Set(["leaf", "end", "records"]);

function emit(
  ctx: ReaderContext,
  members: Placement[],
  group: string,
  picked: Map<string, StoryChoice>,
  appendix: boolean,
  out: { rows: StoryRow[]; extra: StoryRow[]; pending: string[] },
): void {
  const items = members.sort(
    (a, b) => (a.note?.rank ?? -1) - (b.note?.rank ?? -1),
  );
  const ids = items.map((item) => item.id);
  const links = linearLinks(ctx.levels(), ids);
  const edges = links.map((l) => [l.from, l.to] as [string, string]);
  for (const scene of partialOrder(items, edges)) {
    const { lines, ...meta } = dialogue(ctx, scene.id, picked.get(scene.id));
    // Other paths are listed once at the end; they never follow the reading.
    if (appendix && (ctx.isGraph(scene.id) || scene.id.startsWith("sns_"))) {
      out.extra.push(...otherReadings(ctx, scene.id, lines));
    }
    out.rows.push({
      kind: "scene",
      scriptAfter: links.filter((l) => l.to === scene.id),
      ...scene,
      ...meta,
    });
    for (const line of lines) {
      out.rows.push({
        ...line,
        kind: "line",
        scene: scene.id,
        group,
        editorial: !!scene.note,
        section: scene.section,
      });
    }
    if (
      !SETTLED.has(meta.status) ||
      meta.preferred ||
      meta.detached ||
      meta.gaps?.length ||
      lines.some((l) => l.missing || l.body === null)
    ) {
      out.pending.push(scene.id);
    }
  }
}

/** The complete reading of `scope`; a pure function of snapshot and options. */
export function assemble(
  ctx: ReaderContext,
  scope: string,
  choices: StoryChoice[],
  appendix: boolean,
  guide: boolean,
): Assembled {
  const picked = new Map(choices.map((c) => [c.id, c]));
  if (picked.size !== choices.length) throw Error("同一场景只能提供一条路径");
  const { steps, unplaced } = scopeSteps(ctx, scope);
  const placed = place(steps, unplaced, guide);
  const inventory = new Set(placed.map((p) => p.id));
  for (const id of picked.keys())
    if (!inventory.has(id)) throw Error(`场景不在当前范围 ${id}`);

  const counts: Record<Section, number> = {
    direct: 0,
    candidate: 0,
    ambiguous: 0,
    unplaced: 0,
  };
  const groups = new Map<string, Placement[]>();
  for (const p of placed) {
    counts[p.section]++;
    const group = groupOf(p);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(p);
  }
  const out = {
    rows: [] as StoryRow[],
    extra: [] as StoryRow[],
    pending: [] as string[],
  };
  const emitGroup = (group: string): void =>
    emit(ctx, groups.get(group) ?? [], group, picked, appendix, out);
  for (const q of steps) {
    out.rows.push({
      kind: "quest",
      id: q.quest,
      mission: q.mission,
      title: q.title,
      prev: q.prev,
      offPath: q.offPath,
      unresolvedOrder: q.unresolvedOrder,
      parallelGroup: q.group,
      description: q.description,
      objectives: q.objectives,
      unresolved: q.refs.filter((r) => r.target !== "records"),
    });
    emitGroup(q.quest);
  }
  emitGroup("ambiguous");
  emitGroup("unplaced");
  out.rows.push(...out.extra);
  return { rows: out.rows, pending: out.pending, counts, steps: steps.length };
}
