/**
 * One row of a story reading. Rows are plain data with a `kind` that tells a
 * reader what they are looking at; the other fields depend on the kind and
 * are documented on the tool. They are deliberately loose: they mirror the
 * snapshot's own record shapes and travel to the caller as JSON unchanged.
 */

export type StoryRowKind =
  /** A mission step with its objectives and unresolved references. */
  | "quest"
  /** A scene header: how it was placed, its status and its gaps. */
  | "scene"
  /** A line, option, caption or image message on the reading path. */
  | "line"
  /** Text that only another path of the same scene reaches. */
  | "alternative"
  /** A source record of the scene that no path reached. */
  | "unmapped";

export interface StoryRow {
  kind: StoryRowKind;
  [field: string]: unknown;
}

/** Path a reader chose for one scene. */
export interface StoryChoice {
  id: string;
  /** Successor node ids for a dialogue tree. */
  via?: string[];
  /** 1-based picks for a chat thread. */
  picks?: number[];
}
