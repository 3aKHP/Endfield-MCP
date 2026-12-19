/**
 * Shapes stored in a text snapshot (contract §5). The producer owns them;
 * only fields this server reads are declared. Everything here is data as it
 * comes out of the database, before any reading decision is applied.
 */

/** One reference from a localization key to the place that uses it. */
export interface OriginRow {
  /** Localization key. */
  k: string;
  /** Domain of the reference: `dlg`, `option`, `voice`, `table`, … */
  kind: string;
  /** Table and record position, e.g. `DialogTextTable/dlg_e7m1_1_003`. */
  src: string;
  /** Id of the material the reference can be opened in; empty when unknown. */
  scene: string;
  /** Speaker or owner name when known. */
  actor: string;
  /** Position inside the material. */
  seq: number;
  /** Body in the requested language, `null` when the key has none there. */
  body: string | null;
}

/** Domains a search can be narrowed to; `all` also covers text of unknown use. */
export const ORIGIN_KINDS = [
  "dlg",
  "option",
  "summary",
  "archive",
  "voice",
  "rich",
  "radio",
  "remotecomm",
  "cutscene",
  "black",
  "env",
  "mission",
  "sns",
  "sns-option",
  "text",
  "table",
] as const;
export type OriginKind = (typeof ORIGIN_KINDS)[number];

export type LinkTarget = "script-flag" | "mission" | "records" | "unresolved";

/** A reference from a mission step or action to a scene, flag or mission. */
export interface LinkRow {
  m: string;
  /** Step that holds the reference; empty for mission-level actions. */
  q: string;
  scene: string;
  /** Condition or action type as named by the game data. */
  role: string;
  /** JSON path of the reference inside the mission definition. */
  path: string;
  /** What the reference points at, as far as the snapshot can tell. */
  target: LinkTarget;
}

export interface Objective {
  label: string | null;
  alternatives: Array<string | null>;
  type?: string;
  expression?: string;
}

export interface Quest {
  id: string;
  prev: string[];
  desc: string | null;
  objectives: Objective[];
  refs: LinkRow[];
}

export interface Mission {
  id: string;
  title: string | null;
  description: string | null;
  character: string | null;
  type: number | null;
  /** Main path as declared by the game data. */
  path: string[];
  steps: Quest[];
  primary: Quest[];
  /** Steps outside the declared main path. */
  extra: Quest[];
  /** References held by mission-level actions. */
  actions: LinkRow[];
}

export interface MissionHit {
  id: string;
  title: string | null;
  type: number | null;
  character: string | null;
  /** Steps that matched. */
  steps: string[];
  sample: string | null;
}

export interface SnsChoice {
  id: string;
  label: string;
  to: string | number;
}

export interface SnsNode {
  actor: string | null;
  body: string | null;
  contentType?: number;
  mediaRefs?: string[];
  end: boolean;
  next: string | number;
  choices: SnsChoice[];
}

export interface SnsChat {
  start: string | number;
  nodes: Record<string, SnsNode>;
}

export type ChatLine =
  | { at: string | number; src: string; selection: string; label: string }
  | {
      at: string | number;
      src: string;
      actor: string | null;
      body: string | null;
      contentType?: number;
      mediaRefs?: string[];
    };

export interface ChatReading {
  lines: ChatLine[];
  status: "end" | "choose" | "cycle";
  /** Node of the pending choice. */
  at?: string | number;
  choices?: SnsChoice[];
}

export type SpokenLine = {
  at: string;
  cinematic?: string;
  start?: number;
  end?: number;
  src: string;
  k: string | null;
  actor: string;
  body: string | null;
  /** Key of a line or option whose text the snapshot does not contain. */
  missing?: string;
  option?: boolean;
};

export interface Clip {
  start: number;
  end: number;
  key: string;
  options: string[];
  offset: number;
}

export interface TimedOption {
  uid: string;
  start: number;
  duration: number;
  values: string[];
}

export interface Track {
  path: string;
  clips: Clip[];
  timed: TimedOption[];
  unmatched: number;
  optionCount: number;
  unlinked: string[];
  /** Set when two resources claim the same track name. */
  ambiguous?: boolean;
  duplicate?: string;
}

export interface Anchor {
  q: string;
  event?: number;
  zone?: string;
  pos?: number;
  error?: number;
  tracking?: string;
}

/** A place where a level script or an NPC configuration names a scene. */
export interface Evidence {
  id: string;
  file: string;
  pattern: string;
  original?: string;
  mission?: string;
  npc?: string;
  index?: number;
  pos?: number;
  poolIndex?: number;
  action?: number | null;
  events?: number[];
  anchors: Anchor[];
}

export interface FlowNode {
  id: number;
  type: number;
  start: number;
  end: number;
  next: number;
  branches: number[];
  scenes: string[];
}

export interface FlowEvent {
  id: number;
  first: number;
  event?: number;
  zone?: string;
}

export interface Flow {
  events: FlowEvent[];
  nodes: FlowNode[];
}

export interface LevelIndex {
  byScene: Map<string, Evidence[]>;
  flows: Record<string, Flow>;
}
