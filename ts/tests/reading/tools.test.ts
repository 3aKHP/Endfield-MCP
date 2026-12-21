/**
 * Tool-layer tests over the real tool surface: an MCP client is connected to
 * a server registered exactly like `server.ts` does, against a synthetic
 * snapshot installed through the production installer. No game text, no
 * network: `ef_wiki_*` calls stop at argument validation.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { bindCharacterStore } from "../../src/data/characters.js";
import { SnapshotStore } from "../../src/data/snapshotStore.js";
import { bindTextStore } from "../../src/data/texts.js";
import { bindWorldviewStore } from "../../src/data/worldview.js";
import { ReadingAccess } from "../../src/reading/access.js";
import { SnapshotReader } from "../../src/reading/reader.js";
import { SEARCH_REFERENCES } from "../../src/reading/queries/search.js";
import { readingBinding } from "../../src/reading/story.js";
import { dialogue } from "../../src/reading/storyDialog.js";
import { TOOL_NAMES, registerTools } from "../../src/tools/index.js";
import { FIXTURE_TAG, openPackage, rmTemp } from "./helpers.js";
import { synthetic } from "./synthetic.js";

interface CallResult {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** The parameter surface each tool must expose, in registration order. */
const EXPECTED_PARAMS: Record<string, [string[], string[]]> = {
  ef_search: [
    ["scope", "query", "mode", "lang", "speaker", "offset"],
    ["query"],
  ],
  ef_catalog: [["scope", "parent", "query", "offset"], ["scope"]],
  ef_document: [["kind", "target", "lang", "offset"], ["kind", "target"]],
  ef_story: [
    ["kind", "target", "cursor", "guide", "appendix", "choices", "lang"],
    ["kind", "target"],
  ],
  ef_timeline: [["kind", "target", "section", "offset"], ["kind", "target"]],
  ef_character: [["name", "section", "lang", "offset"], ["name", "section"]],
  ef_artwork: [
    [
      "action",
      "group",
      "kind",
      "query",
      "limit",
      "offset",
      "artwork_id",
      "variant",
      "expected_generation",
    ],
    ["action"],
  ],
  ef_wiki_search: [["query", "mode", "limit", "filter_technical"], ["query"]],
  ef_wiki_page: [
    ["title", "action", "section", "direction", "limit"],
    ["title", "action"],
  ],
};

let root: string;
let reader: SnapshotReader;
let access: ReadingAccess;

/** Connect a fresh client/server pair registered like the entry point does. */
async function call(
  name: string,
  args: Record<string, unknown>,
  over: ReadingAccess = access,
): Promise<CallResult> {
  const client = new Client({ name: "test-client", version: "0" });
  const server = new McpServer({ name: "test-server", version: "0" });
  registerTools(server, over);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    return (await client.callTool({ name, arguments: args })) as CallResult;
  } finally {
    await client.close();
    await server.close();
  }
}

/** Run `run` with `EF_STRUCTURED=1`, restored afterwards. */
async function structured<T>(run: () => Promise<T>): Promise<T> {
  process.env.EF_STRUCTURED = "1";
  try {
    return await run();
  } finally {
    delete process.env.EF_STRUCTURED;
  }
}

/** The reopen call a rejected cursor must offer, parsed out of the message. */
function reopenOf(text: string): { tool: string; arguments: unknown } {
  const marker = "请从首页重新开始：";
  const at = text.indexOf(marker);
  expect(at).toBeGreaterThan(-1);
  return JSON.parse(text.slice(at + marker.length));
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ef-tools-"));
  const opened = await openPackage(root, {
    mutate: (db, snapshot) => {
      synthetic(db, snapshot);
      // A thread the snapshot knows but that no source record points at.
      db.run("insert into sns values(?,?)", [
        "sns_orphan_1",
        JSON.stringify({
          start: "1",
          nodes: {
            "1": {
              actor: "测试员",
              body: "合成孤儿通讯",
              contentType: 1,
              end: true,
              next: "",
              choices: [],
            },
          },
        }),
      ]);
    },
  });
  reader = opened.reader;
  // Mirror what server.ts binds so catalog and character queries resolve.
  const store = new SnapshotStore(reader.db, reader.snapshot);
  bindTextStore(store);
  bindCharacterStore(store);
  bindWorldviewStore(store);
  access = ReadingAccess.ready(
    reader,
    FIXTURE_TAG,
    opened.manifest.database.bytes,
  );
});

afterAll(() => {
  access.close();
  rmTemp(root);
});

describe("tool surface", () => {
  test("tools/list is exactly the nine tools with a fixed parameter snapshot", async () => {
    const client = new Client({ name: "test-client", version: "0" });
    const server = new McpServer({ name: "test-server", version: "0" });
    registerTools(server, access);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const { tools } = await client.listTools();
      expect([...tools.map((t) => t.name)].sort()).toEqual(
        [...TOOL_NAMES].sort(),
      );
      expect(tools.every((t) => (t.description?.length ?? 0) > 0)).toBe(true);
      for (const tool of tools) {
        const [props, required] = EXPECTED_PARAMS[tool.name] ?? [[], []];
        expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(props);
        expect([...(tool.inputSchema.required ?? [])].sort()).toEqual(
          [...required].sort(),
        );
        if (tool.name === "ef_artwork") {
          expect((tool as Record<string, unknown>).outputSchema).toBeUndefined();
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("the ef_search description tells referenceCount apart from origins", async () => {
    const client = new Client({ name: "test-client", version: "0" });
    const server = new McpServer({ name: "test-server", version: "0" });
    registerTools(server, access);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const { tools } = await client.listTools();
      const description =
        tools.find((t) => t.name === "ef_search")?.description ?? "";
      expect(description).toContain("referenceCount");
      expect(description).toContain("全部域的引用总数");
      expect(description).toContain("origins 只列当前 scope 内的引用");
      expect(description).toContain(`至多 ${SEARCH_REFERENCES} 条`);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("text and structured content agree under EF_STRUCTURED=1", async () => {
    const plain = await call("ef_search", { query: "合成台词一" });
    expect(plain.isError).toBeFalsy();
    expect(plain.structuredContent).toBeUndefined();

    await structured(async () => {
      const r = await call("ef_search", { query: "合成台词一" });
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent).toBeDefined();
      expect(r.content[0]!.text).toBe(JSON.stringify(r.structuredContent));
    });
  });

  test("an unavailable snapshot answers with a Chinese reason and a retry command", async () => {
    const unavailable = ReadingAccess.unavailable(
      "尚未安装文本快照，且已用 EF_STORY_AUTO_INSTALL=0 关闭自动安装",
      "endfield-mcp story install",
    );
    const r = await call("ef_search", { query: "合成台词一" }, unavailable);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("本地游戏资料不可用");
    expect(r.content[0]!.text).toContain("endfield-mcp story install");
  });

  test("a rejected cursor offers the reopen call for every refusal reason", async () => {
    const kind = "scene";
    const target = "dlg_tmain1_1";
    const gen = reader.snapshot.slice(0, 12);
    const lines = dialogue(reader, target, undefined, "CN").lines;
    const binding = readingBinding(
      reader.snapshot,
      kind,
      target,
      "CN",
      [],
      lines,
    );
    const reopen = { tool: "ef_story", arguments: { kind, target } };
    const cases: Array<[string, string, string]> = [
      ["format", "nonsense", "续读位置格式无效"],
      ["generation", `${"f".repeat(12)}.${"a".repeat(24)}.0`, "数据代际已改变"],
      ["binding", `${gen}.${"b".repeat(24)}.0`, "场景、语言或路径已改变"],
      ["position", `${gen}.${binding}.999999999`, "无效页码"],
    ];
    for (const [reason, cursor, message] of cases) {
      const r = await call("ef_story", { kind, target, cursor });
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain(message);
      expect(reopenOf(r.content[0]!.text)).toEqual(reopen);
    }
  });

  test("ef_document answers not found with guidance for an unknown scene", async () => {
    const r = await call("ef_document", {
      kind: "scene",
      target: "dlg_missing_9",
    });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe(
      "未找到资料「dlg_missing_9」。请从 ef_search 或 ef_timeline 的命中中取得标识",
    );
  });

  test("ef_document opens a graph or a thread that has no source records", async () => {
    await structured(async () => {
      const cases: Array<[string, object]> = [
        [
          "dlg_tmain1_3",
          {
            tool: "ef_story",
            arguments: { kind: "scene", target: "dlg_tmain1_3", lang: "CN" },
          },
        ],
        [
          "sns_orphan_1",
          { tool: "ef_story", arguments: { kind: "chat", target: "sns_orphan_1" } },
        ],
      ];
      for (const [target, read] of cases) {
        const r = await call("ef_document", { kind: "scene", target });
        expect(r.isError).toBeFalsy();
        const data = r.structuredContent!;
        expect(data.total).toBe(0);
        expect(data.rows).toEqual([]);
        expect(data.read).toEqual(read);
      }
    });
  });

  test("ef_wiki_page rejects argument combinations without touching the network", async () => {
    for (const args of [
      { title: "Endfield", action: "sections", section: 1 },
      { title: "Endfield", action: "read", direction: "outbound" },
      { title: "Endfield", action: "categories", limit: 10 },
    ]) {
      const r = await call("ef_wiki_page", args);
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toBe(
        "section 仅用于 read；direction 和 limit 仅用于 links。",
      );
    }
  });
});
