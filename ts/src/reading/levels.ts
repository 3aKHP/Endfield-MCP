/**
 * Level script evidence: where a level script or an NPC configuration names
 * a scene, and which action paths inside a script can reach it.
 *
 * This evidence is a candidate, not a playing order. A script may contain
 * several events that trigger in different situations, and server-side
 * conditions are not in the client data. The functions here only report what
 * the script's own structure says: which actions precede which without a
 * branch in between, and which event entries reach an action.
 */

import type {
  Evidence,
  Flow,
  FlowEvent,
  FlowNode,
  LevelIndex,
} from "./types.js";

/** Build the lookup from the `levels` resource; refuses a mismatched index. */
export function levelIndex(data: unknown, snapshot: string): LevelIndex {
  const raw = data as {
    snapshot?: unknown;
    evidence?: unknown;
    flows?: unknown;
  } | null;
  if (!raw || raw.snapshot !== snapshot)
    throw Error("关卡索引与任务快照不一致");
  if (
    !Array.isArray(raw.evidence) ||
    !raw.flows ||
    typeof raw.flows !== "object"
  ) {
    throw Error("关卡索引缺少证据或脚本流");
  }
  const byScene = new Map<string, Evidence[]>();
  for (const r of raw.evidence as Evidence[]) {
    const list = byScene.get(r.id);
    if (list) list.push(r);
    else byScene.set(r.id, [r]);
  }
  return { byScene, flows: raw.flows as Record<string, Flow> };
}

/** Action ids reachable from `first` by following successors and branches. */
export function trace(
  nodes: Array<{ id: number; next: number; branches: number[] }>,
  first: number,
): Set<number> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const pending = [first];
  const seen = new Set<number>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === -1 || seen.has(id)) continue;
    const node = byId.get(id);
    if (!node) throw Error(`missing action ${id}`);
    seen.add(id);
    pending.push(node.next, ...node.branches);
  }
  return seen;
}

/** A sequence of actions inside one script, without branches in between. */
export interface ScriptLink {
  from: string;
  to: string;
  event: number;
  file: string;
  actions: number[];
}

/**
 * Links between scenes that one event of one script plays back to back
 * through a single, non-branching chain of actions. A scene named by two
 * references, or through two events, yields nothing: it may play elsewhere.
 */
export function linearLinks(index: LevelIndex, ids: string[]): ScriptLink[] {
  const wanted = new Set(ids);
  const links: ScriptLink[] = [];
  const anchored = (id: string): Evidence[] =>
    (index.byScene.get(id) ?? []).filter((r) => r.action != null);
  for (const id of wanted) {
    const refs = anchored(id);
    if (refs.length !== 1 || refs[0]!.events?.length !== 1) continue;
    const ref = refs[0]!;
    const graph = index.flows[ref.file];
    if (!graph) continue;
    const event = ref.events![0]!;
    const actions = new Map<number, FlowNode>(
      graph.nodes.map((n) => [n.id, n]),
    );
    let node = actions.get(ref.action!);
    const seen = new Set<number>();
    while (node && !seen.has(node.id) && !node.branches.length) {
      seen.add(node.id);
      node = actions.get(node.next);
      if (!node || seen.has(node.id)) break;
      if (node.scenes.length) {
        for (const next of node.scenes) {
          if (!wanted.has(next) || id === next) continue;
          const targets = anchored(next);
          const target = targets.length === 1 ? targets[0] : undefined;
          if (
            target &&
            target.file === ref.file &&
            target.action === node.id &&
            target.events?.length === 1 &&
            target.events[0] === event
          ) {
            links.push({
              from: id,
              to: next,
              event,
              file: ref.file,
              actions: [...seen, node.id],
            });
          }
        }
        break;
      }
    }
  }
  return links;
}

export interface EventPath {
  event: FlowEvent;
  /** Actions that both lead to the reference and are reachable from the event. */
  actions: FlowNode[];
}

/** For each reference to a scene: the events it belongs to and the actions on their way. */
export function eventPaths(
  index: LevelIndex,
  scene: string,
): Array<{ ref: Evidence; paths: EventPath[] }> {
  return (index.byScene.get(scene) ?? []).map((ref) => {
    const graph = index.flows[ref.file];
    if (!graph || ref.action == null) return { ref, paths: [] };
    const paths = graph.events
      .filter((event) => ref.events?.includes(event.id))
      .map((event) => {
        const reachable = trace(graph.nodes, event.first);
        // Only the part of the script that can lead to the referenced action.
        const ancestors = new Set<number>([ref.action!]);
        for (let changed = true; changed; ) {
          changed = false;
          for (const n of graph.nodes) {
            if (
              !ancestors.has(n.id) &&
              [n.next, ...n.branches].some((x) => ancestors.has(x))
            ) {
              ancestors.add(n.id);
              changed = true;
            }
          }
        }
        return {
          event,
          actions: graph.nodes.filter(
            (n) => reachable.has(n.id) && ancestors.has(n.id),
          ),
        };
      });
    return { ref, paths };
  });
}
