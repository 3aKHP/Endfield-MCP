/**
 * Continuous reading of a story scope, one page at a time.
 *
 * The whole itinerary (see `storyAssemble.ts`) is a pure function of the
 * snapshot, the scope and the reader's options, so any page can be
 * recomputed from its cursor at any time, including by another process.
 *
 * The cursor binds all of that: the generation, a digest of the exact
 * itinerary (which covers scope, path, language-free text and options under
 * the current reading rules), and the page position. A cursor from another
 * generation, another path or another option set is refused with the reason,
 * never silently continued.
 */

import { createHash } from "node:crypto";
import type { ReaderContext } from "./context.js";
import { assemble, type Assembled } from "./storyAssemble.js";
import type { StoryChoice, StoryRow } from "./storyRow.js";

/** Bumped whenever this server changes how a reading is assembled or paged. */
export const READING_RULES = 1;

/** Upper bounds of one page: rows, and characters of row JSON. */
export const PAGE_ROWS_MAX = 100;
export const PAGE_CHARS = 10000;

export const STORY_NOTICE =
  "按任务主路径阅读。offPath 为另列步骤，仅依据 prev，独立入口及同前置步骤无先后保证。parallelGroup 内各子任务之间及同一步的场景之间仅 scriptAfter 有脚本动作前序线索。direct 为任务引用，candidate 为推测。note 为人工导读建议，不改变原始证据。未编排的冲突及未定位资料另附在末尾。多入口仅有一条带时码时优先展示该入口并标出 preferred；SNS 默认推进唯一选项。fork/choose 停在分支，后续场景仍列出。records 为资料排列。appendix 开启时，alternative 为其他路径新见的文本，unmapped 为表中余项，均不能接在前文当作后续剧情。末页 review 列出需复核的场景，翻完不保证完整演出。1.1 为人工圈定九项任务及三个目标引用的子任务。";

export type CursorRefusal = "format" | "generation" | "binding" | "position";

/** A cursor that must not be continued. */
export class CursorError extends Error {
  constructor(
    message: string,
    readonly reason: CursorRefusal,
  ) {
    super(message);
  }
}

export interface StoryPage {
  scope: string;
  appendix: boolean;
  guide: boolean;
  offset: number;
  total: number;
  steps: number;
  counts: Record<string, number>;
  rows: StoryRow[];
  next: string | null;
  reviewCount: number;
  /** Scenes to re-check; present on the last page only. */
  review?: string[];
  notice: string;
}

const CURSOR = /^([a-f0-9]{12})\.([a-f0-9]{24})\.(\d{1,9})$/;

/** Cursor of a page: `<generation 12 hex>.<binding 24 hex>.<offset>`. */
export function cursorOf(
  generation: string,
  binding: string,
  offset: number,
): string {
  return `${generation.slice(0, 12)}.${binding}.${offset}`;
}

/** Read a cursor; throws {@link CursorError} naming what does not fit. */
export function parseCursor(
  cursor: string,
  generation: string,
): { binding: string; offset: number } {
  const m = CURSOR.exec(cursor);
  if (!m) throw new CursorError("续读位置格式无效", "format");
  if (m[1] !== generation.slice(0, 12)) {
    throw new CursorError(
      "数据代际已改变，不能在新一代文本快照上续读旧游标",
      "generation",
    );
  }
  const offset = Number(m[3]);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new CursorError("无效页码", "position");
  return { binding: m[2]!, offset };
}

/** Digest of whatever a page depends on, under the current reading rules. */
export function readingBinding(...parts: unknown[]): string {
  return createHash("sha256")
    .update(JSON.stringify([READING_RULES, ...parts]))
    .digest("hex")
    .slice(0, 24);
}

// One assembled itinerary per snapshot, reused while the same reading
// continues. The digest is computed with the assembly: it covers exactly
// what the assembly depends on, and re-serializing every row of the whole
// itinerary on each page call would cost more than the assembly itself.
const memo = new WeakMap<
  ReaderContext,
  { input: string; data: Assembled; binding: string }
>();

function assembled(
  ctx: ReaderContext,
  scope: string,
  choices: StoryChoice[],
  appendix: boolean,
  guide: boolean,
): { data: Assembled; binding: string } {
  const input = JSON.stringify([scope, choices, appendix, guide]);
  const entry = memo.get(ctx);
  if (entry && entry.input === input) return entry;
  const data = assemble(ctx, scope, choices, appendix, guide);
  const built = {
    input,
    data,
    binding: readingBinding(ctx.snapshot, data.rows),
  };
  memo.set(ctx, built);
  return built;
}

/** One page of the reading. Throws {@link CursorError} for a cursor from elsewhere. */
export function readThrough(
  ctx: ReaderContext,
  scope: string,
  cursor = "",
  choices: StoryChoice[] = [],
  limit = 32,
  appendix = false,
  guide = false,
): StoryPage {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_ROWS_MAX)
    throw Error("页长无效");
  const { data, binding } = assembled(ctx, scope, choices, appendix, guide);
  const position = cursor
    ? parseCursor(cursor, ctx.snapshot)
    : { binding, offset: 0 };
  if (cursor && position.binding !== binding) {
    throw new CursorError(
      "续读位置所属的任务、路径或阅读选项已改变",
      "binding",
    );
  }
  if (cursor && position.offset >= data.rows.length)
    throw new CursorError("无效页码", "position");

  const page: StoryRow[] = [];
  let size = 0;
  for (
    let i = position.offset;
    i < data.rows.length && page.length < limit;
    i++
  ) {
    const row = data.rows[i]!;
    const n = JSON.stringify(row).length;
    if (page.length && size + n > PAGE_CHARS) break;
    page.push(row);
    size += n;
  }
  const end = position.offset + page.length;
  return {
    scope,
    appendix,
    guide,
    offset: position.offset,
    total: data.rows.length,
    steps: data.steps,
    counts: data.counts,
    rows: page,
    next: end < data.rows.length ? cursorOf(ctx.snapshot, binding, end) : null,
    reviewCount: data.pending.length,
    review: end === data.rows.length ? data.pending : undefined,
    notice: STORY_NOTICE,
  };
}
