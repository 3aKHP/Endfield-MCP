/**
 * Missions: definitions, their references to scenes, and how a reader's
 * words find them.
 *
 * A mission keeps its steps, the declared main path and every reference a
 * step or an action holds. The snapshot cannot always tell what a reference
 * points at; the target class says how far it got (`records` when the scene
 * has text, `mission`, `script-flag`, or `unresolved`).
 */

import type { Database } from "bun:sqlite";
import type {
  LinkRow,
  LinkTarget,
  Mission,
  MissionHit,
  Quest,
} from "./types.js";

/** The nine missions of the verified 1.1 main story scope. */
export const MAIN_11: readonly string[] = [
  "e7m1",
  "e7m2",
  "e7m3",
  "e7m4",
  "c27m1",
  "c27m2",
  "c27m3",
  "c27m4",
  "c27m5",
];

interface StoredMission {
  id?: string;
  title?: string | null;
  description?: string | null;
  character?: string | null;
  type?: number | null;
  path?: string[];
  steps?: Quest[];
}

function stored(db: Database, id: string): StoredMission {
  const row = db
    .query<{ data: string }, [string]>("select data from missions where id=?")
    .get(id);
  if (!row) throw Error(`未收录任务 ${id}`);
  return JSON.parse(row.data) as StoredMission;
}

function classify(
  link: Omit<LinkRow, "target">,
  hasText: (scene: string) => boolean,
): LinkRow {
  let target: LinkTarget;
  if (link.role === "CheckLevelScriptPropertyBool") target = "script-flag";
  else if (link.role === "mission-state") target = "mission";
  else target = hasText(link.scene) ? "records" : "unresolved";
  return { ...link, target };
}

/** Mission definition with each step's and action's references attached. */
export function loadMission(
  db: Database,
  id: string,
  hasText: (scene: string) => boolean,
): Mission {
  const m = stored(db, id);
  const links = db
    .query<Omit<LinkRow, "target">, [string]>(
      "select * from links where m=? order by rowid",
    )
    .all(id)
    .map((link) => classify(link, hasText));
  const steps = (m.steps ?? []).map((q) => ({
    ...q,
    prev: q.prev ?? [],
    objectives: q.objectives ?? [],
    refs: links.filter((l) => l.q === q.id),
  }));
  const path = m.path ?? [];
  const primary = path.flatMap((k) => steps.filter((s) => s.id === k));
  return {
    id,
    title: m.title ?? null,
    description: m.description ?? null,
    character: m.character ?? null,
    type: m.type ?? null,
    path,
    steps,
    primary,
    extra: steps.filter((s) => !path.includes(s.id)),
    actions: links.filter((l) => !l.q),
  };
}

export function missionIds(db: Database): string[] {
  return db
    .query<{ id: string }, []>("select id from missions order by id")
    .all()
    .map((r) => r.id);
}

/** Whether the mission table holds the id. */
export function hasMission(db: Database, id: string): boolean {
  return !!db.query("select 1 from missions where id=?").get(id);
}

const text = (v: string | null | undefined): string => v ?? "";

/**
 * Missions whose id, title, description, character or step wording contains
 * the keyword. Steps that match are listed; a mission matched only by its
 * identity has an empty step list.
 */
export function findMissions(
  db: Database,
  keyword: string,
  loader: (id: string) => Mission,
): MissionHit[] {
  const term = keyword.trim();
  if (!term) throw Error("需要关键词");
  const ids = db
    .query<{ id: string }, [string]>(
      "select id from missions where instr(data,?)>0 order by id",
    )
    .all(term)
    .map(({ id }) => id);
  return ids
    .map((id) => {
      const m = loader(id);
      const steps = [...m.primary, ...m.extra].filter(
        (q) =>
          text(q.desc).includes(term) ||
          q.objectives.some(
            (o) =>
              text(o.label).includes(term) ||
              (o.alternatives ?? []).some((a) => text(a).includes(term)),
          ),
      );
      const identity = [id, m.title, m.description, m.character].some((x) =>
        text(x).includes(term),
      );
      if (!steps.length && !identity) return null;
      return {
        id,
        title: m.title,
        type: m.type,
        character: m.character,
        steps: steps.map((q) => q.id),
        sample: steps[0]?.desc ?? m.description,
      };
    })
    .filter((hit): hit is MissionHit => hit !== null);
}
