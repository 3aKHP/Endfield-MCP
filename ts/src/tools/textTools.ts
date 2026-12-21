/**
 * Text lookup tools: search the snapshot, browse its catalogs, and read the
 * documents they point at. Each one validates its arguments with a zod
 * schema, delegates to one query in `reading/queries/`, and returns the
 * result as text (and, with `EF_STRUCTURED=1`, as structured content).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ArtworkAccess } from "../artwork/access.js";
import { projectDocumentData, projectDocumentOutput } from "../artwork/projection.js";
import { LANGUAGES } from "../data/languages.js";
import type { ReadingAccess } from "../reading/access.js";
import { catalog, CATALOG_SCOPES } from "../reading/queries/catalog.js";
import { DOCUMENT_KINDS, readDocument } from "../reading/queries/document.js";
import { SEARCH_KINDS, search } from "../reading/queries/search.js";
import { reply, replyWith, withTool } from "./toolRuntime.js";

const id = z.string().trim().min(1).max(240);
const offset = z.number().int().min(0).max(10_000_000).default(0);
const lang = z.enum(LANGUAGES).default("CN");

const PAGING =
  "分页：把 continue 原样作为下一次调用，或把 next 传给 offset。";

/** `ef_search`, `ef_catalog` and `ef_document`. No I/O happens at registration. */
export function registerTextTools(
  server: McpServer,
  access: ReadingAccess,
  artwork?: ArtworkAccess | null,
): void {
  server.tool(
    "ef_search",
    [
      "查游戏内文本并返回可打开的来源。默认按连续原文匹配十四种语言。",
      "scope=all 时也返回用途未知的文本（usage 为 table 或 unlinked）。同一句正文被多处使用时算一条命中：referenceCount 是全部域的引用总数，origins 只列当前 scope 内的引用（至多 4 条）。",
      `命中里的 open 读全文和多语言；origins 里的 open 直接打开所在资料。${PAGING}`,
    ].join(" "),
    {
      scope: z
        .enum(SEARCH_KINDS)
        .default("all")
        .describe(
          "资料域：dlg 台词、option 选项、voice 语音、archive 档案、cutscene 过场、radio 无线电、sns 通讯、text 字幕等；all 为全局。",
        ),
      query: z
        .string()
        .trim()
        .min(1)
        .max(240)
        .describe(
          "连续原文片段；regex 模式下为正则表达式（不区分大小写，最长 120 个字符）。",
        ),
      mode: z
        .enum(["literal", "regex"])
        .default("literal")
        .describe(
          "literal 匹配连续片段（默认）；regex 按正则匹配，过慢会被中止并提示缩小范围。",
        ),
      lang,
      speaker: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .optional()
        .describe("只返回由该角色或对象说出、持有的文本，如「提弗洛斯」。"),
      offset,
    },
    withTool("ef_search", async (a) =>
      reply(
        await search(access, {
          scope: a.scope,
          query: a.query,
          mode: a.mode,
          lang: a.lang,
          speaker: a.speaker,
          offset: a.offset,
        }),
      ),
    ),
  );

  server.tool(
    "ef_catalog",
    [
      "浏览目录并取得可打开的目标：任务、通讯、干员、文献、百科，以及主线和邀约的范围清单。",
      "mission 用 query 传任务名、说明里的短语或自然语言问题（如「1.1主线」「提弗洛斯的邀约」）。",
      "main 和 invitation 列出已核定、候选与缺失的范围及其依据。拿到目录项后，用其中的 open 开始阅读。" +
        PAGING,
    ].join(" "),
    {
      scope: z
        .enum(CATALOG_SCOPES)
        .describe(
          "mission 任务、chat 通讯、character 干员、lore 游戏内文献、wiki 游戏内百科、main 主线范围、invitation 邀约范围。",
        ),
      parent: id
        .optional()
        .describe("lore、wiki 的分类或分组 ID，来自上一层的目录项。"),
      query: id
        .optional()
        .describe("筛选词。mission 下用于定位任务；invitation 下传干员名。"),
      offset,
    },
    withTool("ef_catalog", (a) =>
      reply(
        catalog(access, {
          scope: a.scope,
          parent: a.parent,
          query: a.query,
          offset: a.offset,
        }),
      ),
    ),
  );

  server.tool(
    "ef_document",
    [
      "按引用阅读资料：游戏内文献 lore、百科 wiki、场景的原始记录 scene，以及某个本地化键的原文与全部引用 text。",
      "标识来自 ef_search 的命中、ef_catalog 的目录项或 ef_timeline 的场景。scene 按资料排列，不代表演出顺序；text 返回各语言译文并标出缺译。" +
        PAGING,
    ].join(" "),
    {
      kind: z
        .enum(DOCUMENT_KINDS)
        .describe("lore 文献、wiki 百科条目、scene 场景记录、text 本地化键。"),
      target: id.describe("目录项的 itemId 或 entryId、场景 ID，或本地化键。"),
      lang,
      offset,
    },
    withTool("ef_document", (a) => {
      const result = readDocument(access, {
        kind: a.kind,
        target: a.target,
        lang: a.lang,
        offset: a.offset,
      });
      const projectedData = projectDocumentData(result, artwork);
      const rendered = projectedData.markdown
        ? projectDocumentOutput(projectedData, projectedData.markdown, artwork)
        : JSON.stringify(projectedData);
      return replyWith(projectedData, rendered);
    }),
  );
}
