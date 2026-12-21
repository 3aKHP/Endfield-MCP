/**
 * stdio smoke test through the MCP SDK against a real binary and a real
 * snapshot: spawns the entry point, lists the tools and drives all nine.
 *
 * Usage (from the package directory):
 *   EF_STORY_DB=<database> bun run scripts/smoke-stdio.ts
 *   EF_STORY_HOME=<store>  bun run scripts/smoke-stdio.ts
 *
 * The snapshot comes from `EF_STORY_DB` (a database read as-is) or from
 * `EF_STORY_HOME` (the current generation of a store, as the server itself
 * resolves it). `EF_BIN` names the executable under test: an installed
 * package's bin (`<prefix>/bin/endfield-mcp`) by default the freshly built
 * `dist/server.js`. Assertions are structural; snapshot-specific numbers
 * belong to `scripts/reading-accept.ts`. No network: auto-install and the
 * background update check are switched off.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";

const entry =
  process.env.EF_BIN ?? join(import.meta.dir, "..", "dist", "server.js");
const db = process.env.EF_STORY_DB;
const home = process.env.EF_STORY_HOME;
if (!db && !home) {
  console.error(
    "EF_STORY_DB must name a text snapshot database, or EF_STORY_HOME a store with a current generation",
  );
  process.exit(2);
}
// The entry point is executed through its shebang, so it must be executable.
accessSync(entry, constants.X_OK);

const client = new Client({ name: "endfield-mcp-smoke", version: "1" });
let calls = 0;

type Data = Record<string, any>;

/** Call one tool; with `fail` the call must answer with an error result. */
async function call(
  name: string,
  args: Record<string, unknown>,
  fail = false,
): Promise<Data> {
  const result = await client.callTool({ name: `ef_${name}`, arguments: args });
  calls++;
  const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
  assert.equal(!!result.isError, fail, `${name}: ${text.slice(0, 200)}`);
  if (!fail)
    assert(result.structuredContent, `${name} returned no structured content`);
  return (fail ? { text } : result.structuredContent) as Data;
}

const questions = [
  { kind: "main", target: "1.1", who: "提弗洛斯" },
  { kind: "invitation", target: "提弗洛斯", who: "提弗洛斯" },
] as const;

try {
  await client.connect(
    new StdioClientTransport({
      command: entry,
      env: {
        ...(db ? { EF_STORY_DB: db } : {}),
        ...(home ? { EF_STORY_HOME: home } : {}),
        EF_STRUCTURED: "1",
        EF_STORY_AUTO_INSTALL: "0",
        EF_STORY_UPDATE_HOURS: "0",
      },
    }),
  );
  const list = await client.listTools();
  assert.deepEqual(list.tools.map((t) => t.name).sort(), [
    "ef_artwork",
    "ef_catalog",
    "ef_character",
    "ef_document",
    "ef_search",
    "ef_story",
    "ef_timeline",
    "ef_wiki_page",
    "ef_wiki_search",
  ]);
  const artworkTool = list.tools.find((t) => t.name === "ef_artwork") as
    | Record<string, unknown>
    | undefined;
  assert(
    artworkTool && artworkTool.outputSchema === undefined,
    "ef_artwork must not declare outputSchema",
  );
  console.log("tools/list bytes", Buffer.byteLength(JSON.stringify(list)));

  const artOff = await client.callTool({
    name: "ef_artwork",
    arguments: { action: "list" },
  });
  calls++;
  assert.equal(!!artOff.isError, false, "ef_artwork off-mode should not error");
  assert.equal(
    artOff.structuredContent,
    undefined,
    "ef_artwork must not emit structuredContent",
  );
  assert.match(
    (artOff.content as Array<{ text?: string }>)[0]?.text ?? "",
    /EF_ARTWORK_MODE=off/,
  );

  for (const { kind, target } of questions) {
    let cursor: string | undefined;
    let offset = 0;
    let quests = 0;
    let steps = -1;
    do {
      const page: Data = await call("story", {
        kind,
        target,
        cursor,
        guide: true,
        appendix: true,
      });
      if (steps < 0) steps = page.steps;
      assert.equal(page.steps, steps);
      assert.equal(page.offset, offset);
      assert(page.rows.length > 0);
      if (!cursor)
        await call(
          "story",
          {
            kind,
            target,
            cursor: `${page.next ?? ""}`.replace(/^.{12}/, "000000000000"),
          },
          true,
        );
      cursor = page.next ?? undefined;
      offset += page.rows.length;
      quests += page.rows.filter((r: Data) => r.kind === "quest").length;
      assert(!JSON.stringify(page.rows).includes("ef_lab"));
    } while (cursor);
    assert.equal(quests, steps);
    console.log(kind, "rows", offset, "steps", steps);
    const timeline = await call("timeline", { kind, target });
    assert(timeline.rows.length > 0);
    assert(
      timeline.rows.every((row: Data) =>
        row.scenes.every((s: Data) => s.open?.tool?.startsWith("ef_")),
      ),
    );
  }

  // A cursor is refused, with the parameters to restart, when it does not belong.
  const first = await call("story", { kind: "mission", target: "sm2l9m1" });
  const refused = await call(
    "story",
    { kind: "mission", target: "sm2l9m3", cursor: first.next },
    true,
  );
  assert.match(refused.text, /重新开始/);
  await call("story", { kind: "main", target: "9.9" });
  assert.match(
    (await call("catalog", { scope: "main" })).rows[0].status,
    /verified|candidate/,
  );

  const chat = await call("story", { kind: "chat", target: "sns_e7m4_1" });
  assert(chat.rows.some((r: Data) => r.mediaRefs?.length));
  assert(
    (await call("story", { kind: "scene", target: "dlg_e7m3_3" })).rows.length >
      0,
  );

  const name = "提弗洛斯";
  const basic = await call("character", { section: "basic", name });
  assert.match(basic.id, /^chr_/);
  const voices = await call("character", { section: "voices", name });
  assert(voices.total > 0);
  assert(
    (await call("character", { section: "archives", name })).rows[0].text.body,
  );
  assert(
    (await call("character", { section: "stories", name })).invitations.length >
      0,
  );
  assert.match(voices.rows[0].condition, /解锁|条件/);

  // A search hit opens the exact record it was found in.
  const voiceHit = (
    await call("search", { scope: "voice", query: voices.rows[0].text.body })
  ).rows[0];
  assert.equal(voiceHit.origins[0].open.tool, "ef_character");
  const reopened = await call("character", voiceHit.origins[0].open.arguments);
  assert.equal(reopened.rows[0].text.src, voiceHit.origins[0].src);

  const hit = (await call("search", { scope: "all", query: name })).rows[0];
  assert.equal(hit.open.tool, "ef_document");
  const text = await call("document", hit.open.arguments);
  assert.equal(text.body, hit.body);
  assert(Array.isArray(text.missingLanguages));
  assert.equal(text.rows[0].open.tool, "ef_document");
  await call("document", { kind: "text", target: "not-a-key" }, true);

  for (const scope of ["lore", "wiki"]) {
    const categories = await call("catalog", { scope });
    const groups = await call("catalog", {
      scope,
      parent: categories.rows[0].categoryId,
    });
    const entries = await call("catalog", {
      scope,
      parent: groups.rows[0].firstLvId ?? groups.rows[0].groupId,
    });
    const doc = await call("document", {
      kind: scope,
      target: entries.rows[0].itemId ?? entries.rows[0].entryId,
    });
    assert(doc.title || doc.entryId);
  }

  // Regex mode is bounded: a useful pattern answers, a catastrophic one
  // returns promptly whichever way the budget cuts it — a bounded result or
  // the abort message as an error.
  const regex = await call("search", {
    scope: "dlg",
    query: "^.{0,40}提弗洛斯",
    mode: "regex",
  });
  assert(regex.rows.length > 0);
  const started = performance.now();
  const probe = await client.callTool({
    name: "ef_search",
    arguments: { scope: "all", query: "(a+)+$", mode: "regex", lang: "EN" },
  });
  calls++;
  const probeText = (probe.content as Array<{ text?: string }>)[0]?.text ?? "";
  assert(
    !probe.isError || probeText.includes("时间预算"),
    `the catastrophic regex neither answered nor aborted on its budget: ${probeText.slice(0, 200)}`,
  );
  assert(
    performance.now() - started < 10_000,
    "the catastrophic regex probe did not return within the budget",
  );
  await call(
    "search",
    { scope: "all", query: "x".repeat(300), mode: "regex" },
    true,
  );
  console.log(
    "regex bounded in",
    Math.round(performance.now() - started),
    "ms",
  );

  console.log("stdio OK", calls, "calls through", entry);
} finally {
  await client.close();
}
