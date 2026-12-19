/**
 * The scope catalog: what exists for the main story and for invitations,
 * each entry verified, candidate or missing.
 *
 * A verified scope is one a person checked against the game data. Its checks
 * are re-run on the current snapshot every time, so a data change that
 * breaks one downgrades the scope instead of silently keeping the claim.
 * Candidates are leads with the reason they exist. Nothing is promoted from
 * a name match alone, and the game data does not record which version a
 * mission belongs to: groups by id prefix say so.
 */

import type { ReaderContext } from "./context.js";
import { discover } from "./discover.js";
import { MAIN_11 } from "./missions.js";
import { storyCall } from "./openers.js";
import { CHILD_MISSIONS } from "./scopes.js";
import type { Quest } from "./types.js";

export type ScopeStatus = "verified" | "candidate" | "missing";

export interface ScopeCheck {
  label: string;
  ok: boolean;
}

export interface ScopeEntry {
  kind: "main" | "invitation";
  /** What to pass as `target` to read this scope. */
  id: string;
  title: string;
  status: ScopeStatus;
  missions: string[];
  /** Where the scope's standing comes from. */
  evidence: string[];
  /** Facts re-checked against the current snapshot; verified scopes only. */
  checks: ScopeCheck[];
  open: ReturnType<typeof storyCall>;
}

const MAIN_SOURCE = "https://endfield.hypergryph.com/news/6003";
const INVITATION_SOURCE = "https://endfield.hypergryph.com/news/2653";
/** Wording that makes a reader's words an invitation question. */
export const INVITATION_WORDING = /邀请|邀约/;

/** Human-checked main story scopes. */
const MAIN_SCOPES: Array<{ id: string; missions: readonly string[] }> = [
  { id: "1.1", missions: MAIN_11 },
];

/** Human-checked invitations, by the character's display name in the game data. */
const VERIFIED_INVITATIONS: Array<{ character: string; mission: string }> = [
  { character: "提弗洛斯", mission: "sm2l9m1" },
];

/** Whether the reader's words name the main scope: `1.1`, `1.1 主线`, `1.1版本主线`. */
export function namesMainScope(keyword: string, id: string): boolean {
  const query = keyword.trim();
  const escaped = id.replaceAll(".", "\\.");
  return (
    query === id ||
    (new RegExp(`(?:^|[^\\d.])${escaped}(?![\\d.])`).test(query) &&
      query.includes("主线"))
  );
}

function stepsOf(ctx: ReaderContext, mission: string): Quest[] {
  return ctx.hasMission(mission) ? ctx.mission(mission).steps : [];
}

function namesObjective(
  ctx: ReaderContext,
  quest: string,
  child: string,
): boolean {
  const mission = quest.split("_q#")[0]!;
  return stepsOf(ctx, mission)
    .filter((q) => q.id === quest)
    .some((q) =>
      q.refs.some(
        (r) =>
          r.target === "mission" &&
          r.scene === child &&
          r.path.includes("/objectiveList/"),
      ),
    );
}

function checkMain(
  ctx: ReaderContext,
  missions: readonly string[],
): ScopeCheck[] {
  const present = missions.filter((id) => ctx.hasMission(id));
  const types = present.map((id) => ctx.mission(id).type);
  const shared = "sns_c27m1_1";
  const namesShared = (id: string): boolean =>
    ctx.hasMission(id) &&
    stepsOf(ctx, id).some((q) => q.refs.some((r) => r.scene === shared));
  return [
    {
      label: "范围内的任务都存在于当前快照",
      ok: present.length === missions.length,
    },
    {
      label: "范围内的任务类型均为 0（主线）",
      ok: types.every((t) => t === 0),
    },
    {
      label: "e7m4 与 c27m1 共同引用同一段通讯",
      ok: namesShared("e7m4") && namesShared("c27m1"),
    },
    ...[...CHILD_MISSIONS].map(
      ([quest, children]): ScopeCheck => ({
        label: `${quest} 的目标以任务状态引用 ${children.join("、")}`,
        ok: children.every((child) => namesObjective(ctx, quest, child)),
      }),
    ),
  ];
}

/** Main story scopes: the verified ones with their checks, then unverified groups. */
export function mainScopes(ctx: ReaderContext): ScopeEntry[] {
  const entries: ScopeEntry[] = [];
  const verified = new Set<string>();
  for (const scope of MAIN_SCOPES) {
    const checks = checkMain(ctx, scope.missions);
    const failed = checks.filter((c) => !c.ok);
    scope.missions.forEach((id) => verified.add(id));
    entries.push({
      kind: "main",
      id: scope.id,
      title: `${scope.id} 主线`,
      status: failed.length ? "candidate" : "verified",
      missions: [...scope.missions],
      evidence: [
        `任务范围经人工核对：官方更新说明以《共饮一江水》收束（${MAIN_SOURCE}）。`,
        ...(failed.length
          ? [`当前快照未通过核对项：${failed.map((c) => c.label).join("；")}`]
          : []),
      ],
      checks,
      open: storyCall("main", scope.id),
    });
  }
  // Remaining main-type missions by id prefix. Which version a group belongs
  // to is not in the game data, so these stay candidates.
  const groups = new Map<string, string[]>();
  for (const id of ctx.missions()) {
    const prefix = /^([a-z]+\d+)m/.exec(id)?.[1];
    if (verified.has(id) || !prefix || ctx.mission(id).type !== 0) continue;
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix)!.push(id);
  }
  for (const [prefix, missions] of [...groups].sort()) {
    entries.push({
      kind: "main",
      id: prefix,
      title: `任务组 ${prefix}（版本归属未核实）`,
      status: "candidate",
      missions,
      evidence: [
        "按任务标识前缀归组，任务类型为 0。",
        "游戏数据不记录任务属于哪个版本。请按任务阅读，不要把任务组当作某一版本的完整记录。",
      ],
      checks: [],
      open: storyCall("mission", missions[0]!),
    });
  }
  return entries;
}

function checkInvitation(
  ctx: ReaderContext,
  character: string,
  mission: string,
): ScopeCheck[] {
  const second = ctx.hasMission(mission)
    ? (ctx.mission(mission).primary[1] ?? ctx.mission(mission).extra[1])
    : undefined;
  return [
    { label: "任务存在于当前快照", ok: !!second },
    {
      label: `第 2 步的任务说明写有应${character}邀请`,
      ok: !!second?.desc?.includes(`${character}邀请`),
    },
  ];
}

/** Fast lookup of verified invitation missions for `who` without scanning all missions. */
export function verifiedInvitationMissions(
  ctx: ReaderContext,
  who: { id: string; name: string },
): string[] {
  const missions: string[] = [];
  for (const v of VERIFIED_INVITATIONS) {
    if (v.character !== who.name) continue;
    if (checkInvitation(ctx, v.character, v.mission).every((c) => c.ok)) {
      missions.push(v.mission);
    }
  }
  return missions;
}

/**
 * Invitations of one character, or only the verified ones when no character
 * is given. Character stories and wording matches are candidates; a
 * character with nothing is reported as missing.
 */
export function invitationScopes(
  ctx: ReaderContext,
  who: { id: string; name: string } | null,
): ScopeEntry[] {
  const entries: ScopeEntry[] = [];
  const seen = new Set<string>();
  for (const v of VERIFIED_INVITATIONS.filter(
    (c) => !who || c.character === who.name,
  )) {
    const checks = checkInvitation(ctx, v.character, v.mission);
    const failed = checks.filter((c) => !c.ok);
    seen.add(v.mission);
    entries.push({
      kind: "invitation",
      id: v.character,
      title: `${v.character}的邀约`,
      status: failed.length ? "candidate" : "verified",
      missions: [v.mission],
      evidence: [
        `任务说明写明应${v.character}邀请。官方更新说明把这段故事与该角色的另一段故事分列（${INVITATION_SOURCE}）。`,
        ...(failed.length
          ? [`当前快照未通过核对项：${failed.map((c) => c.label).join("；")}`]
          : []),
      ],
      checks,
      open: storyCall("invitation", v.character),
    });
  }
  if (!who) return entries;
  const stories = ctx
    .missions()
    .map((id) => ctx.mission(id))
    .filter((m) => m.character === who.id && !seen.has(m.id));
  if (stories.length) {
    for (const m of stories) seen.add(m.id);
    entries.push({
      kind: "invitation",
      id: who.name,
      title: `${who.name}的角色故事`,
      status: "candidate",
      missions: stories.map((m) => m.id),
      evidence: [
        "任务的角色字段指向该干员。是否属于邀约剧情未核实，请读任务说明判断。",
      ],
      checks: [],
      open: storyCall("mission", stories[0]!.id),
    });
  }
  for (const d of discover(ctx, `${who.name}的邀约`).filter(
    (d) =>
      d.kind === "invitation" &&
      d.missions.length === 1 &&
      !seen.has(d.missions[0]!),
  )) {
    entries.push({
      kind: "invitation",
      id: who.name,
      title: d.title ?? who.name,
      status: "candidate",
      missions: d.missions,
      evidence: d.evidence,
      checks: [],
      open: storyCall("mission", d.missions[0]!),
    });
  }
  if (!entries.length) {
    entries.push({
      kind: "invitation",
      id: who.name,
      title: `${who.name}的邀约`,
      status: "missing",
      missions: [],
      evidence: ["当前快照中没有与该角色相关的任务。"],
      checks: [],
      open: {
        tool: "ef_catalog",
        arguments: { scope: "mission", query: who.name },
      },
    });
  }
  return entries;
}

export { MAIN_SCOPES, VERIFIED_INVITATIONS };
