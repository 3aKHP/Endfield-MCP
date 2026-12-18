/**
 * Ordering helpers for reading. They arrange what the evidence gives and
 * never turn an unknown relation into an order.
 *
 * `withExtras` places off-path steps after their last known predecessor;
 * siblings stay in listing order. `partialOrder` is a stable topological
 * sort that gives up and keeps the listing when the edges conflict.
 */

export function withExtras<T extends { id: string; prev: string[] }>(
  primary: T[],
  extra: T[],
): Array<T & { offPath?: boolean; unresolvedOrder?: boolean }> {
  const rows: Array<T & { offPath?: boolean; unresolvedOrder?: boolean }> = [];
  const seen = new Set<string>();
  const rest = new Set(extra);
  const drain = (): void => {
    for (let changed = true; changed; ) {
      changed = false;
      for (const q of [...rest]) {
        if (!q.prev.every((k) => seen.has(k))) continue;
        rest.delete(q);
        seen.add(q.id);
        rows.push({ ...q, offPath: true });
        changed = true;
      }
    }
  };
  for (const q of primary) {
    rows.push(q);
    seen.add(q.id);
    drain();
  }
  drain();
  for (const q of rest)
    rows.push({ ...q, offPath: true, unresolvedOrder: true });
  return rows;
}

/** Stable topological sort; returns `items` unchanged when the edges conflict. */
export function partialOrder<T extends { id: string }>(
  items: T[],
  edges: Array<[string, string]>,
): T[] {
  const rest = new Set(items.map((item) => item.id));
  const ordered: T[] = [];
  while (rest.size) {
    const item = items.find(
      (x) =>
        rest.has(x.id) && !edges.some(([a, b]) => x.id === b && rest.has(a)),
    );
    if (!item) return items;
    ordered.push(item);
    rest.delete(item.id);
  }
  return ordered;
}
