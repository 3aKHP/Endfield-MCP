/**
 * Worker body of the bounded regex search. It runs in its own thread so that
 * a pattern which takes long on some text can be terminated from the main
 * thread, which keeps serving other requests meanwhile.
 *
 * Protocol: receives `{ type: "search", … }`, answers with exactly one
 * `{ type: "done", rows, scanned }` or `{ type: "error", message }`.
 */

import { Database } from "bun:sqlite";
import { parentPort } from "node:worker_threads";

export interface RegexRequest {
  type: "search";
  dbPath: string;
  lang: string;
  pattern: string;
  /** Matches to skip before the page starts. */
  skip: number;
  /** Matches to return: the page plus one, so the caller can tell there is more. */
  take: number;
  kind?: string;
  speaker?: string;
}

export type RegexReply =
  | { type: "done"; rows: Array<{ k: string; body: string }>; scanned: number }
  | { type: "error"; message: string };

function search(request: RegexRequest): RegexReply {
  let pattern: RegExp;
  try {
    pattern = new RegExp(request.pattern, "i");
  } catch (err) {
    return {
      type: "error",
      message: `正则表达式无效：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const db = new Database(request.dbPath, { readonly: true });
  try {
    const params: string[] = [request.lang];
    let sql = "select k,body from words where lang=?";
    if (request.kind) {
      sql +=
        " and exists(select 1 from origin where origin.k=words.k and kind=?)";
      params.push(request.kind);
    }
    if (request.speaker) {
      sql +=
        " and exists(select 1 from origin where origin.k=words.k and actor=?)";
      params.push(request.speaker);
    }
    sql += " order by k";
    const rows: Array<{ k: string; body: string }> = [];
    let matched = 0;
    let scanned = 0;
    // Key order makes the scan deterministic, so pages never repeat or skip.
    // Skip matches before the requested offset inside the worker so large
    // offsets never accumulate or clone unused matches across IPC.
    for (const row of db
      .query<{ k: string; body: string }, string[]>(sql)
      .iterate(...params)) {
      scanned++;
      if (!pattern.test(row.body)) continue;
      matched++;
      if (matched <= request.skip) continue;
      rows.push({ k: row.k, body: row.body });
      if (rows.length >= request.take) break;
    }
    return { type: "done", rows, scanned };
  } finally {
    db.close();
  }
}

parentPort?.on("message", (message: RegexRequest) => {
  parentPort?.postMessage(search(message));
});
