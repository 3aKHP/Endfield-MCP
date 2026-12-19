/**
 * Reviewed scope facts: which missions form the verified 1.1 main story,
 * which objectives stand for reviewed sub-missions, and how a scene id names
 * the mission it belongs to.
 *
 * Only entries a person checked against the game data are listed here. An
 * objective that checks another mission's state can also be a prerequisite,
 * so sub-missions are never inferred from a name match alone; the reader
 * verifies the reference exists before a sub-mission is read.
 */

/** Objectives (in `objectiveList`, comparer 0, state 3) that stand for these sub-missions. */
export const CHILD_MISSIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ["sm2l9m1_q#13", ["sm2l9m2", "sm2l9m3"]],
  ["e7m1_q#1", ["e7m1d5"]],
  ["c27m2_q#4", ["c27m2d5"]],
  ["c27m4_q#2", ["c27m4d5"]],
]);

const PARENT = new Map<string, string>();
for (const [quest, list] of CHILD_MISSIONS) {
  for (const child of list) PARENT.set(child, quest.split("_q#")[0]!);
}

/** Whether a scene id belongs to the mission, or to the mission whose step names it. */
export function sceneMatches(scene: string, missionId: string): boolean {
  const stem = scene.slice(scene.indexOf("_") + 1);
  const parent = PARENT.get(missionId);
  return (
    stem.startsWith(`${missionId}_`) ||
    (!!parent && stem.startsWith(`${parent}_`))
  );
}

/** Mission ids of the main path plus every reviewed sub-mission of a scope. */
export function withChildren(missionIds: readonly string[]): string[] {
  const parentOf = new Map<string, string>();
  for (const [quest, list] of CHILD_MISSIONS) {
    for (const child of list) parentOf.set(child, quest.split("_q#")[0]!);
  }
  const all = [...missionIds];
  for (const child of parentOf.keys()) {
    if (missionIds.includes(parentOf.get(child)!) && !all.includes(child))
      all.push(child);
  }
  return all;
}
