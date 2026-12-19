/**
 * What the reading modules need from an open snapshot. `SnapshotReader`
 * implements it; passing the interface instead of the class keeps every
 * module free of module-level state and of import cycles.
 */

import type { Database } from "bun:sqlite";
import type {
  LevelIndex,
  Mission,
  MissionHit,
  OriginRow,
  Track,
} from "./types.js";

export interface ReaderContext {
  readonly db: Database;
  readonly snapshot: string;
  /** Whether the snapshot holds any source record for the scene. */
  hasText(scene: string): boolean;
  mission(id: string): Mission;
  /** Every mission id, in id order. */
  missions(): string[];
  /** Missions whose identity or step wording contains the keyword. */
  findMissions(keyword: string): MissionHit[];
  /** Scene ids that are not table records. */
  namedScenes(): string[];
  /** Dialogue tree ids with the prefix. */
  graphIds(prefix: string): string[];
  /** Whether a dialogue tree with exactly this id exists. */
  isGraph(id: string): boolean;
  /** Whether a mission with this id exists. */
  hasMission(id: string): boolean;
  /** Whether only a script flag names the scene. */
  isScriptFlagOnly(scene: string): boolean;
  levels(): LevelIndex;
  /** Source records of a scene with text in one language. */
  records(scene: string, lang?: string): OriginRow[];
  /** Dialogue lines and options keyed by source, in one language. */
  textIndex(lang: string): Map<string, OriginRow>;
  /** Actor track by name, when it is present and unambiguous. */
  track(name: string): Track | undefined;
}
