/**
 * In-game chat threads (SNS): a graph of messages and choices.
 *
 * Reading follows one path. At a node with choices the reader either supplies
 * the next pick (1-based) or the reading stops there and returns the choices.
 * Replies to the pick not taken are never read on the same path.
 */

import type { ChatLine, ChatReading, SnsChat, SnsNode } from "./types.js";

/**
 * Read thread `id` along `picks`. Picks are consumed in order, one per choice
 * node. Throws when a pick is out of range or when more picks than choices
 * are given.
 */
export function readChat(
  id: string,
  chat: SnsChat,
  picks: number[] = [],
): ChatReading {
  const { start, nodes } = chat;
  let at: string | number = start;
  let i = 0;
  const seen = new Set<string | number>();
  const lines: ChatLine[] = [];
  while (!seen.has(at)) {
    const n: SnsNode | undefined = nodes[at];
    if (!n) throw Error(`无后继节点 ${at}`);
    if (n.end) {
      if (i !== picks.length) throw Error("多余选项");
      return { lines, status: "end" };
    }
    seen.add(at);
    if (n.choices.length) {
      if (i === picks.length)
        return { lines, status: "choose", at, choices: n.choices };
      const pick = picks[i++];
      const choice = n.choices[pick - 1];
      if (!Number.isInteger(pick) || !choice) throw Error("选项越界");
      lines.push({
        at,
        src: `SNSDialogOptionTable/${choice.id}`,
        selection: choice.id,
        label: choice.label,
      });
      at = choice.to;
    } else {
      lines.push({
        at,
        src: `SNSDialogTable/${id}/${at}`,
        actor: n.actor,
        body: n.body,
        contentType: n.contentType,
        mediaRefs: n.mediaRefs,
      });
      at = n.next;
    }
  }
  return { lines, status: "cycle", at };
}
