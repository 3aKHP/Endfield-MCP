/**
 * Sources: the `origin` table seen from the material side.
 *
 * A scene id (`dlg_e7m1_1`, `cutscene_e7m4_1`, `archive/chr_0034_typhoea`, a
 * table record) collects the references that point at it, with their text in
 * the requested language. This is the raw material a reader opens; the order
 * is the producer's table order, never a playing order.
 */

import type { Database } from "bun:sqlite";
import type { OriginRow } from "./types.js";
import type { Reference } from "./words.js";

/** Sources of one scene with bodies in `lang`, in table order. */
export function sceneRecords(
  db: Database,
  scene: string,
  lang = "CN",
): OriginRow[] {
  return db
    .query<OriginRow, [string, string]>(
      `select o.*,w.body from origin o left join words w on w.k=o.k and w.lang=?
        where o.scene=? order by o.kind,o.seq,o.src`,
    )
    .all(lang, scene);
}

/** Missions and steps that reference a scene. */
export function linksTo(
  db: Database,
  scene: string,
): Array<{ m: string; q: string; role: string; path: string }> {
  return db
    .query<
      { m: string; q: string; role: string; path: string },
      [string]
    >("select m,q,role,path from links where scene=? order by m,q")
    .all(scene);
}

/** Scene ids that are not table records; cached by the reader. */
export function namedScenes(db: Database): string[] {
  return db
    .query<{ scene: string }, []>(
      "select distinct scene from origin where scene<>'' and instr(scene,'/')=0 order by scene",
    )
    .all()
    .map((r) => r.scene);
}

/** Scene ids that only a script flag names; cached by the reader. */
export function scriptFlagScenes(db: Database): Set<string> {
  const rows = db
    .query<{ scene: string }, []>(
      `select distinct l.scene from links l where role='CheckLevelScriptPropertyBool'
      and not exists(select 1 from origin where origin.scene=l.scene)
      and not exists(select 1 from links x where x.scene=l.scene and x.role<>l.role)`,
    )
    .all();
  return new Set(rows.map((r) => r.scene));
}

export interface ProfileRow {
  position: number;
  title?: OriginRow;
  text?: OriginRow;
}

export interface Profile {
  /** Character ids the name resolved to. */
  matched: string[];
  rows: ProfileRow[];
}

// A profile is a pure function of the immutable snapshot: both name
// lookups are full-table passes, so the finished profile is memoized on the
// database, which lives and dies with its reader.
const profileMemo = new WeakMap<Database, Map<string, Profile>>();

/**
 * Archive entries or voice lines of a character. Each entry is a title and a
 * description that share a position. The name is resolved through the
 * character table so that a display name in any language finds the id.
 */
export function profile(
  db: Database,
  name: string,
  kind: "archive" | "voice",
  lang = "CN",
): Profile {
  const key = JSON.stringify([name, kind, lang]);
  let memo = profileMemo.get(db);
  if (!memo) profileMemo.set(db, (memo = new Map()));
  const hit = memo.get(key);
  if (hit) return hit;
  const found = resolveProfile(db, name, kind, lang);
  memo.set(key, found);
  return found;
}

function resolveProfile(
  db: Database,
  name: string,
  kind: "archive" | "voice",
  lang: string,
): Profile {
  const named = db
    .query<{ scene: string }, [string, string]>(
      `select distinct o.scene from origin o left join words w on o.k=w.k and w.lang=?
        where o.kind='table' and o.src like 'CharacterTable/%/name' and w.body=? and w.body<>''
        order by o.scene`,
    )
    .all(lang, name);
  const ids = named.map((r) => r.scene.slice("table/CharacterTable/".length));
  const exact = db
    .query<
      { scene: string },
      [string, string, string]
    >("select distinct scene from origin where kind=? and (actor=? or scene=?)")
    .all(kind, name, `${kind}/${name}`);
  for (const row of exact) ids.push(String(row.scene).slice(kind.length + 1));
  const matched = [...new Set(ids)];
  if (matched.length !== 1) return { matched, rows: [] };
  const grouped = new Map<number, ProfileRow>();
  for (const r of sceneRecords(db, `${kind}/${matched[0]}`, lang)) {
    const index = Math.floor(r.seq / 2);
    if (!grouped.has(index)) grouped.set(index, { position: index + 1 });
    const entry = grouped.get(index)!;
    if (r.seq % 2) entry.text = r;
    else entry.title = r;
  }
  return { matched, rows: [...grouped.values()] };
}

export type { Reference };
