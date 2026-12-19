/**
 * Regex search over the localized text, with a hard time budget.
 *
 * The pattern runs in a worker thread (`regexWorker.ts`). If it has not
 * finished within the budget the worker is terminated and the request fails
 * with a message saying how to narrow it, so neither a slow pattern nor a
 * very long text can hold up the server. Pattern length is capped, at most a
 * few scans run at once, and the result is paged exactly like the substring
 * search.
 */

import { existsSync } from "node:fs";
import type { Database } from "bun:sqlite";
import {
  pageFromKeys,
  checkSearchQuery,
  type SearchPage,
  type SearchQuery,
  type WordHit,
} from "./words.js";
import type { RegexReply, RegexRequest } from "./regexWorker.js";

/** Longest pattern accepted, in characters. */
export const REGEX_MAX_LENGTH = 120;
/** Whole budget of one regex search, worker start included. */
export const REGEX_BUDGET_MS = 1500;
/** Regex scans that may run at the same time. */
export const REGEX_CONCURRENCY = 2;

let active = 0;

/** The compiled worker after `tsc`, the source when run directly. */
function workerUrl(): URL {
  const compiled = new URL("regexWorker.js", import.meta.url);
  return existsSync(compiled)
    ? compiled
    : new URL("regexWorker.ts", import.meta.url);
}

/** Validate a pattern up front; throws a Chinese message. */
export function checkPattern(pattern: string): void {
  if (!pattern.trim()) throw Error("正则表达式不能为空");
  if (pattern.length > REGEX_MAX_LENGTH) {
    throw Error(`正则表达式过长，最多 ${REGEX_MAX_LENGTH} 个字符`);
  }
  try {
    new RegExp(pattern, "i");
  } catch (err) {
    throw Error(
      `正则表达式无效：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function runWorker(
  request: RegexRequest,
  budgetMs: number,
): Promise<RegexReply> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl(), { type: "module" });
    let settled = false;
    const finish = (reply: RegexReply | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (reply instanceof Error) reject(reply);
      else resolve(reply);
    };
    const timer = setTimeout(() => {
      finish(
        Error(
          "正则执行超过时间预算，已中止。请简化表达式、改用文字匹配（默认模式），或用 scope、speaker 缩小范围。",
        ),
      );
    }, budgetMs);
    worker.onmessage = (event: MessageEvent<RegexReply>) => finish(event.data);
    worker.onerror = (event) => finish(Error(`正则执行失败：${event.message}`));
    worker.postMessage(request);
  });
}

/** Regex search with the same paging and filters as the substring search. */
export async function searchRegex(
  db: Database,
  q: SearchQuery,
  budgetMs = REGEX_BUDGET_MS,
): Promise<SearchPage<WordHit>> {
  checkSearchQuery(q);
  checkPattern(q.query);
  if (active >= REGEX_CONCURRENCY)
    throw Error("正则查询繁忙，请稍后重试，或改用文字匹配（默认模式）");
  active++;
  try {
    const reply = await runWorker(
      {
        type: "search",
        dbPath: db.filename,
        lang: q.lang,
        pattern: q.query,
        skip: q.offset,
        take: q.limit + 1,
        kind: q.kind && q.kind !== "all" ? q.kind : undefined,
        speaker: q.speaker,
      },
      budgetMs,
    );
    if (reply.type === "error") throw Error(reply.message);
    // The worker returns matches from the start of the scan; the page is
    // the window that begins at the requested offset.
    return pageFromKeys(
      db,
      q,
      reply.rows.slice(q.offset, q.offset + q.limit),
      reply.rows.length > q.offset + q.limit,
    );
  } finally {
    active--;
  }
}
