/**
 * Finding a story from a reader's words.
 *
 * `discover` turns words into scopes or missions: a verified main scope, a
 * mission named by id, title or wording, or a mission whose step ties a
 * character to an invitation. `resolveStory` is the one resolver behind
 * `ef_story` and `ef_timeline`, so both tools always agree on what a target
 * means. What cannot be resolved comes back with candidates to choose from.
 */

import type { ReaderContext } from "./context.js";
import { storyCall } from "./openers.js";
import {
  INVITATION_WORDING,
  MAIN_SCOPES,
  invitationScopes,
  mainScopes,
  namesMainScope,
  type ScopeEntry,
} from "./scopeCatalog.js";

// The archive-actor list is one full pass over `origin`, one of the
// snapshot's largest tables, and it only depends on that immutable
// snapshot. It is memoized per reader (keyed by it, released with it) and
// filtered per query below;
// keeping the SQL's `order by length(actor) desc` in the cached list and
// filtering in order gives exactly what the per-call query returns.
const actorsMemo = new WeakMap<ReaderContext, string[]>();

function archiveActors(ctx: ReaderContext): string[] {
  let actors = actorsMemo.get(ctx);
  if (!actors) {
    actors = ctx.db
      .query<{ actor: string }, []>(
        "select distinct actor from origin where kind='archive' and length(actor)>=2 order by length(actor) desc",
      )
      .all()
      .map(({ actor }) => actor);
    actorsMemo.set(ctx, actors);
  }
  return actors;
}

export interface Discovered extends Omit<ScopeEntry, "kind"> {
  kind: "main" | "invitation" | "mission";
  type: number | null;
  character: string | null;
  /** Steps that matched the reader's words. */
  steps: string[];
  sample: string | null;
}

/** Turn the reader's words into scopes or missions, best evidence first. */
export function discover(ctx: ReaderContext, keyword: string): Discovered[] {
  const query = keyword.trim();
  // A curated scope is offered as verified only while its checks hold on
  // this snapshot; otherwise the words are searched like any other.
  const curated = mainScopes(ctx).find(
    (e) => e.status === "verified" && namesMainScope(query, e.id),
  );
  if (curated) {
    return [
      {
        kind: "main",
        id: curated.id,
        title: curated.title,
        status: "verified",
        missions: curated.missions,
        evidence: curated.evidence,
        checks: curated.checks,
        open: curated.open,
        steps: [],
        sample: null,
        type: 0,
        character: null,
      },
    ];
  }
  const byKeyword: Discovered[] = ctx.findMissions(query).map((hit) => ({
    kind: "mission",
    id: hit.id,
    title: hit.title ?? hit.id,
    status: "candidate",
    missions: [hit.id],
    evidence: ["任务标识、标题、说明或步骤文字包含关键词。"],
    checks: [],
    open: storyCall("mission", hit.id),
    type: hit.type,
    character: hit.character,
    steps: hit.steps,
    sample: hit.sample,
  }));
  if (byKeyword.length) return byKeyword;
  if (!INVITATION_WORDING.test(query)) return [];
  // The words name an invitation: find the character inside them, then a
  // step where that character and the invitation wording appear together.
  const actors = archiveActors(ctx).filter((actor) => query.includes(actor));
  const found: Discovered[] = [];
  const seenIds = new Set<string>();
  for (const actor of actors) {
    for (const hit of ctx.findMissions(actor)) {
      if (seenIds.has(hit.id)) continue;
      const mission = ctx.mission(hit.id);
      const step = [...mission.primary, ...mission.extra].find((q) =>
        [
          q.desc,
          ...q.objectives.flatMap((o) => [o.label, ...(o.alternatives ?? [])]),
        ].some((v) => v?.includes(actor) && INVITATION_WORDING.test(v)),
      );
      if (!step) continue;
      seenIds.add(hit.id);
      found.push({
        kind: "invitation",
        id: hit.id,
        title: hit.title ?? hit.id,
        status: "candidate",
        missions: [hit.id],
        evidence: ["角色名与邀请用语出现在同一步骤。"],
        checks: [],
        open: storyCall("mission", hit.id),
        type: hit.type,
        character: hit.character,
        steps: [step.id],
        sample: step.desc,
      });
    }
  }
  return found;
}

export interface StoryResolution {
  /** Scope ids to read; empty when the target could not be resolved. */
  scopes: string[];
  /** What to choose from when nothing was resolved. */
  candidates: Array<ScopeEntry | Discovered>;
  message: string | null;
}

const RESOLVED: StoryResolution = { scopes: [], candidates: [], message: null };

/** Resolve what `ef_story` and `ef_timeline` read for a `kind` and `target`. */
export function resolveStory(
  ctx: ReaderContext,
  kind: "main" | "invitation" | "mission",
  target: string,
  character: { id: string; name: string } | null,
): StoryResolution {
  if (kind === "main") {
    const found = discover(ctx, target).filter((d) => d.kind === "main");
    if (found.length) return { ...RESOLVED, scopes: found.map((d) => d.id) };
    return {
      scopes: [],
      candidates: [...discover(ctx, target), ...mainScopes(ctx)],
      message: `没有核定名为「${target}」的主线范围。可按任务读取，或从下面的已核定范围与任务组中选择。`,
    };
  }
  if (kind === "invitation") {
    if (!character)
      return { ...RESOLVED, message: "未找到干员，请用 ef_catalog 查询" };
    const scopes = invitationScopes(ctx, character);
    const verified = scopes
      .filter((e) => e.status === "verified")
      .flatMap((e) => e.missions);
    if (verified.length) return { ...RESOLVED, scopes: [...new Set(verified)] };
    const found = discover(ctx, `${character.name}的邀约`);
    if (found.length) return { ...RESOLVED, scopes: found.map((d) => d.id) };
    return {
      scopes: [],
      candidates: scopes,
      message: `没有找到说明里写有「${character.name}邀请」的任务。下面是与该角色相关的任务。`,
    };
  }
  if (ctx.hasMission(target)) return { ...RESOLVED, scopes: [target] };
  const titled = ctx.findMissions(target).filter((m) => m.title === target);
  if (titled.length) return { ...RESOLVED, scopes: titled.map((m) => m.id) };
  return {
    scopes: [],
    candidates: discover(ctx, target),
    message: `未找到名为「${target}」的任务。下面是文字相近的任务。`,
  };
}
