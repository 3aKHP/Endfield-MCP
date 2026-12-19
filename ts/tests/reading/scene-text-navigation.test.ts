/**
 * Black-box tests for default text-only scene continuation and branching.
 *
 * Launches the MCP server without `EF_STRUCTURED`, verifies that
 * `structuredContent` is absent, and navigates strictly from the Markdown
 * text returned in `content[0].text` over both stdio and stateless HTTP.
 * Compares the same scenes against `EF_STRUCTURED=1` to confirm parity.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { GenerationStore, localPackage } from "../../src/reading/store.js";
import { buildPackage, rmTemp, tempDir } from "./helpers.js";
import { synthetic } from "./synthetic.js";

const pkgDir = join(import.meta.dir, "..", "..");
const entry = process.env.EF_BIN || null;
const SERVER_CMD = entry
  ? [entry]
  : ["bun", join(pkgDir, "src", "server.ts")];

interface ToolCall {
  tool: string;
  arguments: Record<string, unknown>;
}

interface RawResult {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** Extract a JSON call payload from Markdown text only. */
function parseContinueCall(markdown: string): ToolCall | null {
  const block = markdown.match(
    /续读下一页：调用 `([^`]+)`，参数：\s*```json\s*(\{[^\n]+\})\s*```/,
  );
  if (!block) return null;
  return {
    tool: block[1]!,
    arguments: JSON.parse(block[2]!) as Record<string, unknown>,
  };
}

/** Extract every inline branch-choice JSON call from Markdown text only. */
function parseBranchCalls(markdown: string): ToolCall[] {
  const calls: ToolCall[] = [];
  const re = /`((\{"tool":"ef_story","arguments":.*?\}\}))`/g;
  for (const m of markdown.matchAll(re)) {
    calls.push(JSON.parse(m[1]!) as ToolCall);
  }
  return calls;
}

/** Extract the restart call from a CursorError text response. */
function parseRestartCall(text: string): ToolCall | null {
  const marker = "请从首页重新开始：";
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  return JSON.parse(text.slice(idx + marker.length).trim()) as ToolCall;
}

/** Augment the synthetic snapshot with scenes covering every navigation edge case. */
function populateNavigationScenes(db: Database, snapshot: string): void {
  synthetic(db, snapshot);
  const word = db.prepare("insert or replace into words values(?,?,?)");
  const origin = db.prepare("insert or replace into origin values(?,?,?,?,?,?)");
  const graph = db.prepare("insert or replace into graph values(?,?,?,?)");
  const sns = db.prepare("insert or replace into sns values(?,?)");

  // 1. 33-line dialogue scene (2 pages: 20 + 13), in both CN and EN.
  const longNodes: Array<Record<string, unknown>> = [];
  const longEdges: Array<[string, string]> = [];
  for (let i = 1; i <= 33; i++) {
    const key = `dlg_long33_${String(i).padStart(3, "0")}`;
    word.run("CN", key, `合成长台词-${String(i).padStart(2, "0")}`);
    word.run("EN", key, `Synthetic long line ${String(i).padStart(2, "0")}`);
    origin.run(key, "dlg", `DialogTextTable/${key}`, "dlg_long33", "测试员", i);
    longNodes.push({
      id: `n${i}`,
      kind: "DialogTreeTrunkNode",
      lines: [key],
      options: [],
    });
    if (i > 1) longEdges.push([`n${i - 1}`, `n${i}`]);
  }
  graph.run(
    "dlg_long33",
    "Dialog/Json/dlg_long33.json",
    "main/fixture.ab",
    JSON.stringify({ type: 0, nodes: longNodes, edges: longEdges }),
  );

  // 2. 4-branch dialogue fork (unmapped option -> node ids).
  word.run("CN", "dlg_fork4_001", "合成提问");
  origin.run("dlg_fork4_001", "dlg", "DialogTextTable/dlg_fork4_001", "dlg_fork4", "提问者", 0);
  const forkOpts: string[] = [];
  const forkNodes: Array<Record<string, unknown>> = [
    { id: "0", kind: "DialogTreeTrunkNode", lines: ["dlg_fork4_001"], options: [] },
  ];
  const forkEdges: Array<[string, string]> = [["0", "1"]];
  const targets = ["b2", "b6", "b10", "b14"];
  for (let i = 0; i < 4; i++) {
    const optKey = `opt_fork4_${i + 1}`;
    const replyKey = `dlg_fork4_reply_${i + 1}`;
    forkOpts.push(optKey);
    word.run("CN", optKey, `合成选项${i + 1}`);
    origin.run(optKey, "option", `DialogOptionTable/${optKey}`, "dlg_fork4", "", i);
    word.run("CN", replyKey, `合成分支回应${i + 1}`);
    origin.run(replyKey, "dlg", `DialogTextTable/${replyKey}`, "dlg_fork4", "回答者", i + 1);
    forkNodes.push({
      id: targets[i]!,
      kind: "DialogTreeTrunkNode",
      lines: [replyKey],
      options: [],
    });
    forkEdges.push(["1", targets[i]!]);
  }
  forkNodes.splice(1, 0, {
    id: "1",
    kind: "DialogTreeOptionNode",
    lines: [],
    options: forkOpts,
  });
  graph.run(
    "dlg_fork4",
    "Dialog/Json/dlg_fork4.json",
    "main/fixture.ab",
    JSON.stringify({ type: 0, nodes: forkNodes, edges: forkEdges }),
  );

  // 3. Empty dialogue fork (0 lines before choosing).
  word.run("CN", "dlg_efork_a", "空分叉甲");
  origin.run("dlg_efork_a", "dlg", "DialogTextTable/dlg_efork_a", "dlg_efork", "甲", 0);
  word.run("CN", "dlg_efork_b", "空分叉乙");
  origin.run("dlg_efork_b", "dlg", "DialogTextTable/dlg_efork_b", "dlg_efork", "乙", 0);
  graph.run(
    "dlg_efork",
    "Dialog/Json/dlg_efork.json",
    "main/fixture.ab",
    JSON.stringify({
      type: 0,
      nodes: [
        { id: "e1", kind: "DialogTreeExCameraNode", lines: [], options: [] },
        { id: "e2", kind: "DialogTreeExCameraNode", lines: [], options: [] },
        { id: "end", kind: "DialogTreeTrunkNode", lines: ["dlg_efork_a"], options: [] },
      ],
      edges: [
        ["e1", "end"],
        ["e2", "end"],
      ],
    }),
  );

  // 4. Nested dialogue fork (two consecutive forks requiring via prefix).
  for (const [k, body] of [
    ["dlg_nest_1", "嵌套首行"],
    ["dlg_nest_2", "嵌套次行"],
    ["dlg_nest_end", "嵌套终点"],
  ] as const) {
    word.run("CN", k, body);
    origin.run(k, "dlg", `DialogTextTable/${k}`, "dlg_nest", "测试", 0);
  }
  graph.run(
    "dlg_nest",
    "Dialog/Json/dlg_nest.json",
    "main/fixture.ab",
    JSON.stringify({
      type: 0,
      nodes: [
        { id: "r", kind: "DialogTreeTrunkNode", lines: ["dlg_nest_1"], options: [] },
        { id: "a", kind: "DialogTreeTrunkNode", lines: ["dlg_nest_2"], options: [] },
        { id: "b", kind: "DialogTreeTrunkNode", lines: ["dlg_nest_end"], options: [] },
        { id: "x", kind: "DialogTreeTrunkNode", lines: ["dlg_nest_end"], options: [] },
        { id: "y", kind: "DialogTreeTrunkNode", lines: ["dlg_nest_end"], options: [] },
      ],
      edges: [
        ["r", "a"],
        ["r", "b"],
        ["a", "x"],
        ["a", "y"],
      ],
    }),
  );

  // 5. Dialogue with missing cinematic track gap.
  graph.run(
    "dlg_gap1",
    "Dialog/Json/dlg_gap1.json",
    "main/fixture.ab",
    JSON.stringify({
      type: 0,
      nodes: [
        { id: "g1", kind: "DialogTreeCinematicNode", cinematic: "missing_track_xyz", lines: [], options: [] },
        { id: "g2", kind: "DialogTreeExCameraNode", lines: [], options: [] },
      ],
      edges: [["g1", "g2"]],
    }),
  );

  // 6. Long chat (24 rows across 2 pages) with auto-followed single choice + final fork.
  const longSnsNodes: Record<string, Record<string, unknown>> = {};
  for (let i = 1; i <= 23; i++) {
    longSnsNodes[String(i)] = {
      actor: "通讯员",
      body: `合成消息-${String(i).padStart(2, "0")}`,
      contentType: 1,
      end: false,
      next: String(i + 1),
      choices: [],
    };
  }
  longSnsNodes["24"] = {
    actor: null,
    body: null,
    contentType: 1,
    end: false,
    next: "",
    choices: [{ id: "opt_auto_1", label: "单选续话", to: "25" }],
  };
  longSnsNodes["25"] = {
    actor: null,
    body: null,
    contentType: 1,
    end: false,
    next: "",
    choices: [
      { id: "opt_end_1", label: "选择甲", to: "26" },
      { id: "opt_end_2", label: "选择乙", to: "27" },
    ],
  };
  longSnsNodes["26"] = { actor: "通讯员", body: "回复甲", contentType: 1, end: false, next: "28", choices: [] };
  longSnsNodes["27"] = { actor: "通讯员", body: "回复乙", contentType: 1, end: false, next: "28", choices: [] };
  longSnsNodes["28"] = { actor: null, body: null, contentType: 1, end: true, next: "", choices: [] };
  sns.run("sns_long24", JSON.stringify({ start: "1", nodes: longSnsNodes }));

  // 7. Empty chat fork (0 lines before choosing).
  sns.run(
    "sns_efork",
    JSON.stringify({
      start: "1",
      nodes: {
        "1": {
          actor: null,
          body: null,
          contentType: 1,
          end: false,
          next: "",
          choices: [
            { id: "opt_e1", label: "空选甲", to: "2" },
            { id: "opt_e2", label: "空选乙", to: "3" },
          ],
        },
        "2": { actor: "通讯员", body: "空回复甲", contentType: 1, end: false, next: "4", choices: [] },
        "3": { actor: "通讯员", body: "空回复乙", contentType: 1, end: false, next: "4", choices: [] },
        "4": { actor: null, body: null, contentType: 1, end: true, next: "", choices: [] },
      },
    }),
  );

  // 8. Chat with mediaRefs + caption body.
  sns.run(
    "sns_media1",
    JSON.stringify({
      start: "1",
      nodes: {
        "1": {
          actor: "通讯员",
          body: "[图片]（合成插图说明）",
          contentType: 2,
          mediaRefs: ["sns_image_fixture_1"],
          end: false,
          next: "2",
          choices: [],
        },
        "2": { actor: null, body: null, contentType: 1, end: true, next: "", choices: [] },
      },
    }),
  );
}

/** Build an env without `EF_STRUCTURED`. */
function baseEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    EF_STORY_HOME: home,
    EF_STORY_AUTO_INSTALL: "0",
    EF_STORY_UPDATE_HOURS: "0",
    ...extra,
  };
}

async function startStdio(home: string, structured: boolean): Promise<Client> {
  const client = new Client({ name: "text-nav-test", version: "1" });
  const env = baseEnv(home, structured ? { EF_STRUCTURED: "1" } : {});
  await client.connect(
    new StdioClientTransport({
      command: SERVER_CMD[0]!,
      args: SERVER_CMD.slice(1),
      env,
    }),
  );
  return client;
}

async function startHttp(home: string): Promise<{
  client: Client;
  stop: () => Promise<void>;
}> {
  const port = 18000 + Math.floor(Math.random() * 20000);
  const proc = Bun.spawn(SERVER_CMD, {
    env: baseEnv(home, {
      EF_TRANSPORT: "http",
      HOST: "127.0.0.1",
      PORT: String(port),
    }),
    stdout: "ignore",
    stderr: "ignore",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) {
    proc.kill();
    throw new Error("HTTP server did not become ready");
  }
  const client = new Client({ name: "text-nav-http-test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
  await client.connect(transport);
  return {
    client,
    stop: async () => {
      await client.close().catch(() => undefined);
      proc.kill();
      await proc.exited;
    },
  };
}

describe("default text-mode scene navigation (no EF_STRUCTURED)", () => {
  let work = "";
  let home = "";
  let textClient: Client;
  let structClient: Client;
  let httpSession: { client: Client; stop: () => Promise<void> };

  beforeAll(async () => {
    work = tempDir("ef-text-nav-");
    home = join(work, "home");
    const pkg = join(work, "pkg");
    buildPackage(pkg, { mutate: populateNavigationScenes });
    const store = new GenerationStore(home);
    await store.install(localPackage(pkg));
    [textClient, structClient, httpSession] = await Promise.all([
      startStdio(home, false),
      startStdio(home, true),
      startHttp(home),
    ]);
  }, 30_000);

  afterAll(async () => {
    await textClient?.close().catch(() => undefined);
    await structClient?.close().catch(() => undefined);
    await httpSession?.stop().catch(() => undefined);
    if (work) rmTemp(work);
  });

  async function callText(
    client: Client,
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const res = (await client.callTool({ name, arguments: args })) as RawResult;
    expect(res.structuredContent).toBeUndefined();
    expect(res.isError).not.toBe(true);
    return res.content[0]!.text;
  }

  for (const transportName of ["stdio", "http"] as const) {
    const getClient = () => (transportName === "stdio" ? textClient : httpSession.client);

    test(`[${transportName}] reads 33-line scene across pages purely from Markdown`, async () => {
      const c = getClient();
      const p1 = await callText(c, "ef_story", { kind: "scene", target: "dlg_long33" });
      expect(p1).toContain("合成长台词-01");
      expect(p1).toContain("合成长台词-20");
      expect(p1).not.toContain("合成长台词-21");
      const next = parseContinueCall(p1);
      expect(next).not.toBeNull();
      expect(next!.tool).toBe("ef_story");
      expect(next!.arguments.kind).toBe("scene");
      expect(next!.arguments.target).toBe("dlg_long33");

      const p2 = await callText(c, next!.tool, next!.arguments);
      expect(p2).toContain("合成长台词-21");
      expect(p2).toContain("合成长台词-33");
      expect(parseContinueCall(p2)).toBeNull();
      expect(p2).toContain("已结束（状态 leaf，共 33 行");
    });

    test(`[${transportName}] follows 4-branch dialogue fork without guessing option mapping`, async () => {
      const c = getClient();
      const md = await callText(c, "ef_story", { kind: "scene", target: "dlg_fork4" });
      expect(md).toContain("未记录选项文字与后继节点的对应关系");
      const calls = parseBranchCalls(md);
      expect(calls).toHaveLength(4);
      for (const call of calls) {
        expect(call.arguments.cursor).toBeUndefined();
        const follow = await callText(c, call.tool, call.arguments);
        expect(follow).toContain("合成分支回应");
      }
    });

    test(`[${transportName}] navigates empty fork, nested fork, and EN scene`, async () => {
      const c = getClient();

      // Empty fork
      const emptyMd = await callText(c, "ef_story", { kind: "scene", target: "dlg_efork" });
      expect(emptyMd).toContain("0/0");
      const emptyCalls = parseBranchCalls(emptyMd);
      expect(emptyCalls).toHaveLength(2);
      const chosenA = await callText(c, emptyCalls[0]!.tool, emptyCalls[0]!.arguments);
      expect(chosenA).toContain("空分叉甲");

      // Nested fork
      const n1 = await callText(c, "ef_story", { kind: "scene", target: "dlg_nest" });
      const n1Calls = parseBranchCalls(n1);
      expect(n1Calls).toHaveLength(2);
      const n2 = await callText(c, n1Calls[0]!.tool, n1Calls[0]!.arguments);
      expect(n2).toContain('via=["a"]');
      const n2Calls = parseBranchCalls(n2);
      expect(n2Calls).toHaveLength(2);
      const via = ((n2Calls[0]!.arguments.choices as Array<{ via: string[] }>)[0]!).via;
      expect(via).toEqual(["a", "x"]);
      const leaf = await callText(c, n2Calls[0]!.tool, n2Calls[0]!.arguments);
      expect(leaf).toContain("嵌套终点");

      // Non-CN language preserved across pages
      const en1 = await callText(c, "ef_story", { kind: "scene", target: "dlg_long33", lang: "EN" });
      expect(en1).toContain("Synthetic long line 01");
      const enNext = parseContinueCall(en1);
      expect(enNext?.arguments.lang).toBe("EN");
      const en2 = await callText(c, enNext!.tool, enNext!.arguments);
      expect(en2).toContain("Synthetic long line 33");
    });

    test(`[${transportName}] reads long chat with auto-followed pick, final fork, empty fork, and mediaRefs`, async () => {
      const c = getClient();

      // Long chat: page 1 must NOT leak future fork choices
      const c1 = await callText(c, "ef_story", { kind: "chat", target: "sns_long24" });
      expect(c1).toContain("合成消息-01");
      expect(c1).not.toContain("分支选择（共");
      expect(c1).toContain("翻至末页后展示可选动作");
      const cNext = parseContinueCall(c1);
      expect(cNext).not.toBeNull();

      const c2 = await callText(c, cNext!.tool, cNext!.arguments);
      expect(c2).toContain("选择甲");
      expect(c2).toContain("选择乙");
      expect(c2).toContain("编号与选项文字已精确对应");
      const cCalls = parseBranchCalls(c2);
      expect(cCalls).toHaveLength(2);
      expect(cCalls[0]!.arguments.cursor).toBeUndefined();
      // Auto-followed single choice [1] must be preserved in picks
      expect((cCalls[1]!.arguments.choices as Array<{ picks: number[] }>)[0]!.picks).toEqual([1, 2]);
      const reply1 = await callText(c, cCalls[1]!.tool, cCalls[1]!.arguments);
      const replyNext = parseContinueCall(reply1);
      expect(replyNext).not.toBeNull();
      const reply2 = await callText(c, replyNext!.tool, replyNext!.arguments);
      expect(reply2).toContain("回复乙");
      expect(reply2).toContain("已结束（状态 end");

      // Empty chat fork
      const ec = await callText(c, "ef_story", { kind: "chat", target: "sns_efork" });
      expect(ec).toContain("0/0");
      const ecCalls = parseBranchCalls(ec);
      expect(ecCalls).toHaveLength(2);
      expect(await callText(c, ecCalls[0]!.tool, ecCalls[0]!.arguments)).toContain("空回复甲");

      // Media placeholder + caption body both preserved
      const mc = await callText(c, "ef_story", { kind: "chat", target: "sns_media1" });
      expect(mc).toContain("[图片消息 sns_image_fixture_1]");
      expect(mc).toContain("合成插图说明");
    });

    test(`[${transportName}] reports missing, gaps, preferred entries, and rejects bad cursors`, async () => {
      const c = getClient();

      const missing = await callText(c, "ef_story", { kind: "scene", target: "no_such_scene_xyz" });
      expect(missing).toContain("状态：missing");
      expect(missing).not.toBe("# 对话 no_such_scene_xyz · 0/0");

      const gap = await callText(c, "ef_story", { kind: "scene", target: "dlg_gap1" });
      expect(gap).toContain("missing_track_xyz");

      const pref = await callText(c, "ef_story", { kind: "scene", target: "dlg_pref_1" });
      expect(pref).toContain("默认入口");
      expect(pref).toContain("p3");

      // Grab a valid cursor from dlg_long33, then reuse on wrong scene/lang/branch/generation
      const p1 = await callText(c, "ef_story", { kind: "scene", target: "dlg_long33" });
      const validCursor = String(parseContinueCall(p1)!.arguments.cursor);
      const badCases: Array<Record<string, unknown>> = [
        { kind: "scene", target: "dlg_fork4", cursor: validCursor },
        { kind: "scene", target: "dlg_long33", lang: "EN", cursor: validCursor },
        { kind: "scene", target: "dlg_fork4", choices: [{ id: "dlg_fork4", via: ["b2"] }], cursor: validCursor },
        { kind: "scene", target: "dlg_long33", cursor: validCursor.replace(/^.{12}/, "000000000000") },
      ];
      for (const args of badCases) {
        const res = (await c.callTool({ name: "ef_story", arguments: args })) as RawResult;
        expect(res.isError).toBe(true);
        const restart = parseRestartCall(res.content[0]!.text);
        expect(restart).not.toBeNull();
        expect(restart!.arguments.cursor).toBeUndefined();
      }
      // Invalid branch node is also rejected loudly as an error.
      const badBranch = (await c.callTool({
        name: "ef_story",
        arguments: { kind: "scene", target: "dlg_long33", choices: [{ id: "dlg_long33", via: ["nope"] }] },
      })) as RawResult;
      expect(badBranch.isError).toBe(true);
    });
  }

  test("matches EF_STRUCTURED=1 parity on content, sources, options, status, and actions", async () => {
    for (const args of [
      { kind: "scene", target: "dlg_long33" },
      { kind: "scene", target: "dlg_fork4" },
      { kind: "chat", target: "sns_media1" },
      { kind: "scene", target: "dlg_gap1" },
    ]) {
      const md = await callText(textClient, "ef_story", args);
      const sRes = (await structClient.callTool({ name: "ef_story", arguments: args })) as RawResult;
      expect(sRes.isError).not.toBe(true);
      const data = sRes.structuredContent as Record<string, any>;
      expect(md).toContain(`状态：${String(data.status)}`);
      if (data.next) {
        expect(md).toContain(String(data.next));
        expect(parseContinueCall(md)?.arguments).toEqual(data.continue.arguments);
      }
      for (const row of data.rows as Array<Record<string, unknown>>) {
        if (typeof row.src === "string") expect(md).toContain(row.src);
        if (typeof row.body === "string") expect(md).toContain(row.body);
      }
      for (const gap of (data.gaps as string[] | undefined) ?? []) {
        expect(md).toContain(gap);
      }
    }
  });

  test("mission reading and ef_timeline jump work in default text mode", async () => {
    const missionPage = await callText(textClient, "ef_story", { kind: "mission", target: "tmain1" });
    expect(missionPage).toContain("tmain1");
    const tlText = await callText(textClient, "ef_timeline", { kind: "mission", target: "tmain1" });
    const tl = JSON.parse(tlText) as { rows: Array<{ scenes: Array<{ open: ToolCall }> }> };
    const open = tl.rows.flatMap((r) => r.scenes)[0]!.open;
    const opened = await callText(textClient, open.tool, open.arguments);
    expect(opened).toContain("状态：");
  });
});

describe.skipIf(!process.env.EF_STORY_DB)("real snapshot text-mode spot checks", () => {
  let client: Client;
  let tmpHome = "";

  beforeAll(async () => {
    tmpHome = tempDir("ef-real-text-");
    client = new Client({ name: "real-text-nav", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: SERVER_CMD[0]!,
        args: SERVER_CMD.slice(1),
        env: {
          PATH: process.env.PATH ?? "",
          EF_STORY_DB: process.env.EF_STORY_DB!,
          EF_STORY_HOME: tmpHome,
          EF_STORY_AUTO_INSTALL: "0",
          EF_STORY_UPDATE_HOURS: "0",
        },
      }),
    );
  });

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    if (tmpHome) rmTemp(tmpHome);
  });

  test("dlg_e7m3_3 reads 33 rows purely from Markdown", async () => {
    const r1 = (await client.callTool({
      name: "ef_story",
      arguments: { kind: "scene", target: "dlg_e7m3_3" },
    })) as RawResult;
    expect(r1.structuredContent).toBeUndefined();
    const next = parseContinueCall(r1.content[0]!.text);
    expect(next).not.toBeNull();
    const r2 = (await client.callTool({
      name: next!.tool,
      arguments: next!.arguments,
    })) as RawResult;
    expect(r2.structuredContent).toBeUndefined();
    expect(r2.content[0]!.text).toContain("20/33");
    expect(parseContinueCall(r2.content[0]!.text)).toBeNull();
  });

  test("dlg_e7m2_3d5 exposes 4 callable successors", async () => {
    const r = (await client.callTool({
      name: "ef_story",
      arguments: { kind: "scene", target: "dlg_e7m2_3d5" },
    })) as RawResult;
    expect(r.structuredContent).toBeUndefined();
    const calls = parseBranchCalls(r.content[0]!.text);
    expect(calls).toHaveLength(4);
    for (const c of calls) {
      const follow = (await client.callTool({
        name: c.tool,
        arguments: c.arguments,
      })) as RawResult;
      expect(follow.isError).not.toBe(true);
      expect(follow.structuredContent).toBeUndefined();
    }
  });
});
