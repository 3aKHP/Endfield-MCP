/**
 * Stateless Streamable HTTP smoke test against a real binary.
 *
 * Usage (from the package directory):
 *   EF_STORY_DB=<database> bun run scripts/smoke-http.ts
 *
 * Starts the entry point on a free loopback port and checks, over plain
 * HTTP: the health endpoint, `GET /mcp` being 405, the nine-tool list,
 * continuation across requests (nothing is kept between them), concurrent
 * requests, and that a long regex scan does not hold up other requests. A
 * second instance without any snapshot must report 503 on `/health` and
 * still serve the tool list. `EF_BIN` names the executable under test.
 * No network beyond the loopback interface: auto-install is switched off.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "../src/reading/fsRetry.js";
import { anchorReady } from "../src/reading/anchor.js";

const entry =
  process.env.EF_BIN ?? join(import.meta.dir, "..", "dist", "server.js");
const db = process.env.EF_STORY_DB;
/**
 * The retry command follows the first-release anchor: with one, `story
 * install` can download it; without one, only an import can create a snapshot.
 */
const RETRY = anchorReady()
  ? "endfield-mcp story install"
  : "endfield-mcp story import <数据包目录>";

interface Instance {
  base: string;
  stop(): Promise<void>;
}

/** Start one server process and resolve once it reports its listening port. */
async function launch(extra: Record<string, string>): Promise<Instance> {
  // Inherit the environment the test runs in, minus any snapshot setting of
  // its own, so each instance sees exactly the settings given here.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("EF_")),
  );
  const child = Bun.spawn([entry], {
    env: {
      ...env,
      EF_TRANSPORT: "http",
      HOST: "127.0.0.1",
      PORT: "0",
      EF_STRUCTURED: "1",
      EF_STORY_AUTO_INSTALL: "0",
      ...extra,
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill(), 30_000);
  const reader = child.stderr.getReader();
  let log = "";
  let port: string | undefined;
  while (!port) {
    const chunk = await reader.read();
    if (chunk.done) throw Error(`server failed to start:\n${log}`);
    log += new TextDecoder().decode(chunk.value);
    port = log.match(/listening on 127\.0\.0\.1:(\d+)/)?.[1];
  }
  return {
    base: `http://127.0.0.1:${port}`,
    async stop() {
      clearTimeout(timeout);
      child.kill();
      await child.exited;
    },
  };
}

/** One JSON-RPC call; the stateless transport answers with a single SSE data line. */
async function rpc(
  base: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<any> {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  const message = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
  assert(
    !message.error && !message.result.isError,
    JSON.stringify(message).slice(0, 300),
  );
  return message.result;
}

/** A tool call that must answer with an error result. */
async function failing(
  base: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await response.text();
  const message = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
  assert(message.result.isError, "expected an error result");
  return message.result.content[0].text as string;
}

const TOOLS = [
  "ef_artwork",
  "ef_catalog",
  "ef_character",
  "ef_document",
  "ef_search",
  "ef_story",
  "ef_timeline",
  "ef_wiki_page",
  "ef_wiki_search",
];
const names = (result: any): string[] =>
  result.tools.map((t: { name: string }) => t.name).sort();

// A pattern that has to look ahead across most rows: slow enough to overlap
// with other requests, and certain to finish inside its budget.
const LONG_PATTERN = "^(?=.*提)(?=.*洛)(?=.*斯).*";

async function withSnapshot(): Promise<void> {
  const server = await launch({ EF_STORY_DB: db! });
  try {
    const health = await fetch(`${server.base}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "ok");
    assert.equal((await fetch(`${server.base}/mcp`)).status, 405);
    assert.equal(
      (await fetch(`${server.base}/mcp`, { method: "DELETE" })).status,
      405,
    );
    assert.deepEqual(names(await rpc(server.base, "tools/list")), TOOLS);
    const offArt = await rpc(server.base, "tools/call", {
      name: "ef_artwork",
      arguments: { action: "list" },
    });
    assert.equal(offArt.structuredContent, undefined);
    assert.match(String(offArt.content?.[0]?.text ?? ""), /EF_ARTWORK_MODE=off/);

    // Continuation across requests: each request is served by a fresh server object.
    const page = async (cursor?: string) =>
      (
        await rpc(server.base, "tools/call", {
          name: "ef_story",
          arguments: { kind: "main", target: "1.1", cursor },
        })
      ).structuredContent;
    const first = await page();
    const second = await page(first.next);
    assert.equal(second.offset, first.rows.length);
    assert.equal(second.scope, first.scope);

    // Concurrent readers do not interfere with one another.
    const burst = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        rpc(server.base, "tools/call", {
          name: "ef_search",
          arguments: { query: "提弗洛斯", offset: i },
        }),
      ),
    );
    assert(burst.every((r) => Array.isArray(r.structuredContent.rows)));

    // A long regex scan runs off the main thread: another request is not held up.
    const started = performance.now();
    const scan = rpc(server.base, "tools/call", {
      name: "ef_search",
      arguments: { query: LONG_PATTERN, mode: "regex" },
    });
    const quick = await rpc(server.base, "tools/call", {
      name: "ef_catalog",
      arguments: { scope: "character" },
    });
    const quickMs = performance.now() - started;
    await scan;
    const scanMs = performance.now() - started;
    assert(quick.structuredContent.rows.length > 0);
    assert(
      quickMs < 2000 && quickMs * 2 < scanMs + 400,
      `catalog ${Math.round(quickMs)}ms vs scan ${Math.round(scanMs)}ms`,
    );
    console.log(
      `HTTP ok: catalog ${Math.round(quickMs)}ms while regex scan took ${Math.round(scanMs)}ms`,
    );
  } finally {
    await server.stop();
  }
}

async function withoutSnapshot(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "ef-http-empty-"));
  const server = await launch({ EF_STORY_HOME: home });
  try {
    const health = await fetch(`${server.base}/health`);
    assert.equal(health.status, 503);
    const report = await health.json();
    assert.equal(report.status, "unavailable");
    assert.match(report.reason, /EF_STORY_AUTO_INSTALL/);
    assert.equal(report.retry, RETRY);
    const listRes = await rpc(server.base, "tools/list");
    assert.deepEqual(names(listRes), TOOLS);
    const artworkTool = listRes.tools.find(
      (t: { name: string }) => t.name === "ef_artwork",
    );
    assert(
      artworkTool && artworkTool.outputSchema === undefined,
      "ef_artwork must not declare outputSchema",
    );
    const artOff = await rpc(server.base, "tools/call", {
      name: "ef_artwork",
      arguments: { action: "list" },
    });
    assert.equal(
      artOff.structuredContent,
      undefined,
      "ef_artwork must not emit structuredContent",
    );
    const artOffText = String(artOff.content?.[0]?.text ?? "");
    assert.match(artOffText, /EF_ARTWORK_MODE=off/);
    assert(!artOffText.includes(home), "ef_artwork over HTTP must not leak host path");
    const refused = await failing(server.base, "ef_search", { query: "x" });
    assert.ok(
      refused.includes(RETRY),
      `the tool error should name the retry command:\n${refused}`,
    );
    console.log("HTTP ok: no snapshot reports 503 and still lists the tools");
  } finally {
    await server.stop();
    await removeScratch(home);
  }
}

if (db) await withSnapshot();
else console.log("EF_STORY_DB not set: running the no-snapshot case only");
await withoutSnapshot();
