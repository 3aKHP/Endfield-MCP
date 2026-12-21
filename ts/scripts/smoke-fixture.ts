/**
 * Fixture battery: all nine tools through a real binary, no real snapshot.
 *
 * Builds the synthetic package out of the shared fixture — the same content
 * the tool-layer tests use, invented for the tests and free of game text —
 * imports it through the binary's own `story import`, then calls every tool
 * with arguments valid on that package and asserts each answer is well
 * formed: a success must carry structured content of the expected shape, and
 * a failure must be the expected Chinese not-found or validation message.
 * The two wiki tools are called only in ways that need no network.
 *
 * Usage (from the package directory):
 *   bun run scripts/smoke-fixture.ts
 *
 * `EF_BIN` names the executable under test, default the built
 * `dist/server.js`. The store lives in a temporary directory that is removed
 * again. Catches a module the tarball forgot that only one tool loads. No
 * network: auto-install and background updates are off.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { accessSync, constants, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "../tests/reading/helpers.js";
import { synthetic } from "../tests/reading/synthetic.js";
import { removeScratch } from "../src/reading/fsRetry.js";

const pkgDir = join(import.meta.dir, "..");
const entry = process.env.EF_BIN ?? join(pkgDir, "dist", "server.js");
// The entry point is executed through its shebang, so it must be executable.
accessSync(entry, constants.X_OK);

const baseEnv: Record<string, string> = {
  EF_STORY_AUTO_INSTALL: "0",
  EF_STORY_UPDATE_HOURS: "0",
  EF_STRUCTURED: "1",
};

/** The ambient environment without any `EF_*` setting of this machine. */
const cleanEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) => !key.startsWith("EF_") && value !== undefined,
    ),
  ) as Record<string, string>;

interface CallResult {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: Record<string, any>;
  isError?: boolean;
}

const client = new Client({ name: "endfield-mcp-smoke-fixture", version: "1" });
let checks = 0;

/** Call one tool; with `fail` the call must answer with an error result. */
async function call(
  name: string,
  args: Record<string, unknown>,
  fail = false,
): Promise<CallResult> {
  const result = (await client.callTool({
    name: `ef_${name}`,
    arguments: args,
  })) as CallResult;
  const text = result.content[0]?.text ?? "";
  assert.equal(
    !!result.isError,
    fail,
    `ef_${name} ${JSON.stringify(args)}: ${text.slice(0, 200)}`,
  );
  if (!fail) {
    assert(
      result.structuredContent,
      `ef_${name}: no structured content — ${text.slice(0, 120)}`,
    );
    assert(text.length > 0, `ef_${name}: empty text content`);
  }
  return result;
}

const dataOf = async (
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, any>> =>
  (await call(name, args)).structuredContent as Record<string, any>;
const failText = async (
  name: string,
  args: Record<string, unknown>,
): Promise<string> => (await call(name, args, true)).content[0]!.text ?? "";

/** Assert a list answer of the common page shape (`total` is optional). */
function assertPage(label: string, data: Record<string, any>, minRows: number): void {
  checks++;
  assert(typeof data.snapshot === "string", `${label}: no snapshot`);
  assert(data.offset === undefined || typeof data.offset === "number", `${label}: bad offset`);
  assert(data.total === undefined || typeof data.total === "number", `${label}: bad total`);
  assert(Array.isArray(data.rows), `${label}: rows is not a list`);
  assert(data.rows.length >= minRows, `${label}: ${data.rows.length} rows, expected >= ${minRows}`);
}

/** Follow `continue` to the last page; fails on a repeated or unshaped cursor. */
async function readAll(
  args: Record<string, unknown>,
): Promise<{ data: Record<string, any>; pages: number; rows: number }> {
  let cursor: string | undefined;
  let data: Record<string, any> | undefined;
  let pages = 0;
  let rows = 0;
  const seen = new Set<string>();
  do {
    data = await dataOf("story", { ...args, cursor });
    assertPage(`${JSON.stringify(args)} page ${pages}`, data, 1);
    if (cursor) assert(!seen.has(cursor), "cursor repeated: the reading loops");
    seen.add(cursor ?? "");
    if (data.next !== null && data.next !== undefined) {
      assert.match(
        String(data.next),
        /^[a-f0-9]{12}\.[a-f0-9]{24}\.\d+$/,
        "cursor does not have the shape <generation>.<binding>.<position>",
      );
      assert.equal(data.continue?.tool, "ef_story", "no continue call offered");
      assert.equal(
        data.continue.arguments.cursor,
        data.next,
        "continue call carries a foreign cursor",
      );
    }
    cursor = data.next ?? undefined;
    rows += data.rows.length;
    pages++;
    assert(pages < 10_000, "too many pages: the reading does not terminate");
  } while (cursor);
  return { data: data!, pages, rows };
}

/** Import the package through the binary's own `story import`. */
async function importPackage(packageDir: string, home: string): Promise<void> {
  const proc = Bun.spawn([entry, "story", "import", packageDir], {
    cwd: pkgDir,
    env: { ...cleanEnv(), ...baseEnv, EF_STORY_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  assert.equal(await proc.exited, 0, `story import failed: ${stderr || stdout}`);
  const report = JSON.parse(stdout) as { changed: boolean; snapshot: string };
  assert.equal(report.changed, true, "import did not set the generation");
  assert.match(report.snapshot, /^[a-f0-9]{64}$/, "import: no snapshot id");
  console.log(`story import: synthetic snapshot ${report.snapshot.slice(0, 12)}`);
}

const work = mkdtempSync(join(tmpdir(), "ef-smoke-fixture-"));
const home = join(work, "home");
try {
  const packageDir = join(work, "package");
  buildPackage(packageDir, { mutate: (db, snapshot) => synthetic(db, snapshot) });
  await importPackage(packageDir, home);

  await client.connect(
    new StdioClientTransport({
      command: entry,
      env: { ...cleanEnv(), ...baseEnv, EF_STORY_HOME: home },
    }),
  );
  const list = await client.listTools();
  assert.equal(list.tools.length, 9, "tools/list is not the nine tools");
  const artworkTool = list.tools.find((t) => t.name === "ef_artwork") as
    | Record<string, unknown>
    | undefined;
  assert(
    artworkTool && artworkTool.outputSchema === undefined,
    "ef_artwork must not declare outputSchema",
  );

  // --- ef_search -----------------------------------------------------------

  const hit = await dataOf("search", { scope: "all", query: "合成台词一" });
  assertPage("ef_search literal", hit, 1);
  assert.equal(hit.rows[0]!.k, "s_line1");
  assert.equal(hit.rows[0]!.open.tool, "ef_document");

  assertPage("ef_search speaker", await dataOf("search", { scope: "dlg", query: "合成台词一", speaker: "合成干员" }), 1);
  assertPage("ef_search empty", await dataOf("search", { scope: "all", query: "绝不存在的合成文本" }), 0);
  assertPage("ef_search regex", await dataOf("search", { scope: "dlg", query: "^合成", mode: "regex" }), 1);
  // Past the schema's 240-character bound but past the regex limit of 120 too.
  assert.match(await failText("search", { scope: "all", query: "x".repeat(150), mode: "regex" }), /正则表达式过长/);
  console.log("ef_search: literal, speaker, empty, regex, oversize pattern");

  // --- ef_catalog ----------------------------------------------------------

  for (const [scope, minRows] of [
    ["mission", 3],
    ["character", 1],
    ["chat", 1],
    ["main", 1],
  ] as const) {
    assertPage(`ef_catalog ${scope}`, await dataOf("catalog", { scope }), minRows);
  }
  // The synthetic package carries no lore or wiki tables: the catalogs
  // answer with the Chinese missing-resource notice, or with an empty
  // category level when the tables they need exist.
  for (const scope of ["lore", "wiki"] as const) {
    const raw = (await client.callTool({
      name: "ef_catalog",
      arguments: { scope },
    })) as CallResult;
    checks++;
    const text = raw.content[0]?.text ?? "";
    if (raw.isError) {
      assert.match(text, /缺少资料/, `ef_catalog ${scope}: ${text.slice(0, 80)}`);
      console.log(`ef_catalog ${scope}: reports a missing table in Chinese`);
    } else {
      assert(raw.structuredContent, `ef_catalog ${scope}: no structured content`);
      const level = raw.structuredContent!;
      assertPage(`ef_catalog ${scope}`, level, 0);
      assert.equal(level.level, "category");
      assert(typeof level.hint === "string" && level.hint.length > 0);
    }
  }
  assertPage("ef_catalog invitation", await dataOf("catalog", { scope: "invitation", query: "合成干员" }), 1);
  assert.match(await failText("catalog", { scope: "mission", parent: "x" }), /只有 lore 和 wiki 支持 parent/);
  console.log("ef_catalog: mission, character, chat, lore, wiki, main, invitation, parent guard");

  // --- ef_story ------------------------------------------------------------

  const mission = await readAll({ kind: "mission", target: "tmain1" });
  const quests = mission.data.rows.filter(
    (r: Record<string, any>) => r.kind === "quest",
  ).length;
  assert.equal(
    quests,
    mission.data.steps,
    `quest rows ${quests} do not match steps ${mission.data.steps}`,
  );
  assert(mission.data.review !== undefined, "last page carries no review");

  // Without picks the thread stops at its fork and names the choices.
  const chat = await readAll({ kind: "chat", target: "sns_tmain1_1" });
  assert.equal(chat.data.status, "choose", "the thread fork was not reported");
  assert(
    Array.isArray(chat.data.choices) && chat.data.choices.length >= 2,
    `the fork offers no choices: ${JSON.stringify(chat.data.choices)}`,
  );

  const branch = await readAll({
    kind: "chat",
    target: "sns_tmain1_1",
    choices: [{ id: "sns_tmain1_1", picks: [2] }],
  });
  assert(
    branch.rows > 0 && branch.rows !== chat.rows,
    "the other chat branch read nothing else",
  );
  const other = await readAll({
    kind: "chat",
    target: "sns_tmain1_1",
    choices: [{ id: "sns_tmain1_1", picks: [1] }],
  });
  assert(
    JSON.stringify(branch.data.rows) !== JSON.stringify(other.data.rows),
    "both chat branches read the same rows",
  );

  const fork = await dataOf("story", { kind: "scene", target: "dlg_tmain1_1" });
  assertPage("ef_story scene fork", fork, 1);
  assert(
    Array.isArray(fork.choices) && fork.choices.length >= 2,
    `the fork scene offers no choices: ${JSON.stringify(fork.choices)}`,
  );
  assertPage(
    "ef_story scene via",
    await dataOf("story", {
      kind: "scene",
      target: "dlg_tmain1_1",
      choices: [{ id: "dlg_tmain1_1", via: [String(fork.choices[1])] }],
    }),
    1,
  );

  const first = await dataOf("story", { kind: "mission", target: "tmain1" });
  const corrupt = first.next
    ? String(first.next).replace(/^.{12}/, "000000000000")
    : `${"0".repeat(12)}.${"a".repeat(24)}.0`;
  const refused = await failText("story", {
    kind: "mission",
    target: "tmain1",
    cursor: corrupt,
  });
  assert.match(refused, /重新开始/);
  const marker = "请从首页重新开始：";
  const reopen = JSON.parse(
    refused.slice(refused.indexOf(marker) + marker.length),
  ) as { tool: string; arguments: Record<string, unknown> };
  assert.equal(reopen.tool, "ef_story");
  assert(
    !("cursor" in reopen.arguments),
    "the reopen call still carries a cursor",
  );
  const restart = await dataOf("story", reopen.arguments);
  assert.equal(restart.offset, 0, "restart did not start at the first page");

  const choice = await dataOf("story", { kind: "main", target: "1.1" });
  assert(typeof choice.message === "string" && choice.message.length > 0);
  assert(Array.isArray(choice.candidates) && choice.candidates.length >= 1);
  assert(
    choice.candidates.every((c: Record<string, any>) =>
      String(c.open?.tool ?? "").startsWith("ef_"),
    ),
    "a candidate offers no call to open it",
  );

  assert.match(
    await failText("story", { kind: "mission", target: "tmain1", lang: "EN" }),
    /只有中文/,
  );
  console.log(
    `ef_story: mission ${mission.pages}p/${mission.rows}r, chat, other branch, fork+via, cursor refused with reopen, restart, unresolved scope choice, lang guard`,
  );

  // --- ef_timeline ---------------------------------------------------------

  const timeline = await dataOf("timeline", { kind: "mission", target: "tmain1" });
  assertPage("ef_timeline mission", timeline, 1);
  assert(
    timeline.rows.every((row: Record<string, any>) =>
      Array.isArray(row.scenes) && row.scenes.every((s: Record<string, any>) => String(s.open?.tool ?? "").startsWith("ef_")),
    ),
    "a timeline scene offers no call to open it",
  );
  assertPage("ef_timeline invitation", await dataOf("timeline", { kind: "invitation", target: "合成干员" }), 1);
  assertPage("ef_timeline unplaced", await dataOf("timeline", { kind: "mission", target: "tmain1", section: "unplaced" }), 0);
  console.log("ef_timeline: mission, invitation, unplaced");

  // --- ef_character --------------------------------------------------------

  const basic = await dataOf("character", { name: "合成干员", section: "basic" });
  assert.equal(basic.id, "chr_0000_fixture");
  const voices = await dataOf("character", { name: "合成干员", section: "voices" });
  assertPage("ef_character voices", voices, 1);
  assert.match(String(voices.rows[0]!.condition), /解锁|条件|默认/);
  assertPage("ef_character archives", await dataOf("character", { name: "合成干员", section: "archives" }), 1);
  assert.match(await failText("character", { name: "不存在角色", section: "basic" }), /未找到干员/);
  console.log("ef_character: basic, voices with conditions, archives, unknown name");

  // --- ef_document ---------------------------------------------------------

  const text = await dataOf("document", { kind: "text", target: "s_line1" });
  assert(text.body.length > 0, "text document has no body");
  assert(Array.isArray(text.missingLanguages));
  assert.equal(text.rows[0]!.open.tool, "ef_document");

  const scene = await dataOf("document", { kind: "scene", target: "dlg_tmain1_1" });
  assertPage("ef_document scene", scene, 1);
  assert.equal(scene.read.tool, "ef_story");
  const bare = await dataOf("document", { kind: "scene", target: "dlg_tmain1_3" });
  assertPage("ef_document graph without records", bare, 0);
  assert.equal(bare.total, 0);
  assert.equal(bare.read.tool, "ef_story");

  assert.equal(
    await failText("document", { kind: "scene", target: "dlg_missing_9" }),
    "未找到资料「dlg_missing_9」。请从 ef_search 或 ef_timeline 的命中中取得标识",
  );
  assert.match(await failText("document", { kind: "text", target: "not-a-key" }), /未找到原文/);
  assert.match(await failText("document", { kind: "lore", target: "lore_missing" }), /未找到文献|缺少资料/);
  console.log("ef_document: text, scene records, graph without records, three not-found messages");

  // --- the two wiki tools, offline only ------------------------------------

  assert.match(await failText("wiki_search", { query: "Endfield", limit: 0 }), /Validation|greater|必须/);
  assert.equal(
    await failText("wiki_page", { title: "Endfield", action: "sections", section: 1 }),
    "section 仅用于 read；direction 和 limit 仅用于 links。",
  );
  console.log("ef_wiki_search/ef_wiki_page: argument validation answers offline");

  // --- ef_artwork (default EF_ARTWORK_MODE=off under EF_STRUCTURED=1) ------

  const artOffList = (await client.callTool({
    name: "ef_artwork",
    arguments: { action: "list" },
  })) as CallResult;
  checks++;
  assert.equal(!!artOffList.isError, false, "ef_artwork off list should not error");
  assert.equal(artOffList.structuredContent, undefined, "ef_artwork must omit structuredContent");
  assert.match(artOffList.content[0]?.text ?? "", /EF_ARTWORK_MODE=off/);

  // --- ef_artwork enabled fixture check (g1 import + sync list & get) ------

  const artHome = join(work, "artwork-home");
  const g1Dir = join(pkgDir, "tests", "fixtures", "artwork", "g1");
  const artImport = Bun.spawn([entry, "artwork", "import", g1Dir], {
    cwd: pkgDir,
    env: { ...cleanEnv(), ...baseEnv, EF_STORY_HOME: home, EF_ARTWORK_HOME: artHome },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [artOut, artErr] = await Promise.all([
    new Response(artImport.stdout).text(),
    new Response(artImport.stderr).text(),
  ]);
  assert.equal(await artImport.exited, 0, `artwork import failed: ${artErr || artOut}`);

  const artClient = new Client({ name: "endfield-mcp-smoke-artwork", version: "1" });
  try {
    await artClient.connect(
      new StdioClientTransport({
        command: entry,
        env: { ...cleanEnv(), ...baseEnv, EF_STORY_HOME: home, EF_ARTWORK_HOME: artHome, EF_ARTWORK_MODE: "sync" },
      }),
    );
    const listed = (await artClient.callTool({
      name: "ef_artwork",
      arguments: { action: "list", group: "character" },
    })) as CallResult;
    checks++;
    assert.equal(!!listed.isError, false, "ef_artwork enabled list failed");
    assert.equal(listed.structuredContent, undefined, "ef_artwork list must omit structuredContent");
    assert.match(listed.content[0]?.text ?? "", /art:character:portrait:chr_0000_fixture/);

    const got = (await artClient.callTool({
      name: "ef_artwork",
      arguments: { action: "get", artwork_id: "art:character:portrait:chr_0000_fixture", variant: "large" },
    })) as CallResult;
    checks++;
    assert.equal(!!got.isError, false, "ef_artwork enabled get failed");
    assert.equal(got.structuredContent, undefined, "ef_artwork get must omit structuredContent");
    assert.equal(got.content.length, 2, "ef_artwork get must return [text, image]");
    assert.equal(got.content[0]?.type, "text");
    assert.equal(got.content[1]?.type, "image");
    assert.equal(got.content[1]?.mimeType, "image/webp");
    const webp = Buffer.from(got.content[1]?.data ?? "", "base64");
    assert.equal(webp.subarray(0, 4).toString("ascii"), "RIFF", "invalid WebP RIFF header");
    assert.equal(webp.subarray(8, 12).toString("ascii"), "WEBP", "invalid WebP WEBP header");
    console.log("ef_artwork: off-mode guidance + g1 sync list/get WebP verified");
  } finally {
    await artClient.close();
  }

  console.log(`fixture OK, ${checks} shaped answers through ${entry}`);
} finally {
  await client.close();
  await removeScratch(work);
}
