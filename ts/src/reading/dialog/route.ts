/**
 * Routing through one dialogue tree.
 *
 * The tree is a graph of nodes and connections. Walking it only follows
 * actual connections; it never invents an order. Where several successors
 * are possible the walk stops (`fork`) and lists the candidates, unless the
 * reader names the next node. Auxiliary nodes without successors (camera,
 * light, actor, summary) are kept as references, not as steps.
 */

export interface GraphNode {
  id: string;
  kind: string;
  cinematic?: string;
  content?: string;
  lines: string[];
  options: string[];
}

export interface Graph {
  type?: number;
  nodes: GraphNode[];
  edges: [string, string][];
}

export type WalkStatus = "no-entry" | "fork" | "cycle" | "leaf";

export interface Walk {
  status: WalkStatus;
  steps: Array<GraphNode & { auxiliary: string[] }>;
  /** Nodes with neither incoming nor outgoing connections. */
  detached: string[];
  /** Nodes that can start a walk. */
  candidates: string[];
  /** Nodes with text that this walk did not reach. */
  unvisited: string[];
}

const AUXILIARY = new Set([
  "DialogTreeExActorNode",
  "DialogTreeExSummaryNode",
  "DialogTreeExCameraNode",
  "DialogTreeExLightNode",
]);

/** Walk `graph` from its entry, following `via` at each fork in turn. */
export function route(graph: Graph, via: string[] = []): Walk {
  const nodes = new Map<string, GraphNode>();
  for (const n of graph.nodes) {
    if (nodes.has(n.id)) throw Error(`对话图节点 ID 重复：${n.id}`);
    nodes.set(n.id, n);
  }
  const incoming = new Set<string>();
  const outgoing = new Map<string, Set<string>>();
  for (const [from, to] of graph.edges) {
    if (!nodes.has(from) || !nodes.has(to))
      throw Error(`对话图连线引用了不存在的节点：${from} → ${to}`);
    incoming.add(to);
    if (!outgoing.has(from)) outgoing.set(from, new Set());
    outgoing.get(from)!.add(to);
  }
  const side = (id: string): boolean =>
    AUXILIARY.has(nodes.get(id)?.kind ?? "") && !outgoing.has(id);
  const detached = graph.nodes
    .filter((n) => !incoming.has(n.id) && !outgoing.has(n.id))
    .map((n) => n.id);
  let candidates = graph.nodes
    .filter((n) => !incoming.has(n.id) && outgoing.has(n.id))
    .map((n) => n.id);
  const seen = new Set<string>();
  const steps: Walk["steps"] = [];
  let used = 0;
  const finish = (status: WalkStatus): Walk => {
    if (used !== via.length) throw Error("多余的分支节点");
    return {
      status,
      steps,
      detached,
      candidates,
      unvisited: graph.nodes
        .filter((n) => !seen.has(n.id) && !side(n.id))
        .map((n) => n.id),
    };
  };
  if (!candidates.length) return finish("no-entry");
  while (candidates.length) {
    if (candidates.length > 1 && used === via.length) return finish("fork");
    const id = candidates.length === 1 ? candidates[0]! : via[used++]!;
    if (!candidates.includes(id)) throw Error("分支节点不在候选中");
    if (seen.has(id)) return finish("cycle");
    seen.add(id);
    const dest = [...(outgoing.get(id) ?? [])];
    steps.push({ ...nodes.get(id)!, auxiliary: dest.filter(side) });
    candidates = dest.filter((x) => !side(x));
  }
  return finish("leaf");
}
