/**
 * Wiki tools: the two entry points to the online English wiki at
 * endfield.wiki.gg. They are the only tools that need external network
 * access; a wiki failure never affects the local text tools and the reverse.
 *
 * Tool names use the `ef_` prefix. Descriptions are written in Chinese; the
 * wiki content is English and is returned as is.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  getCategories,
  getLinks,
  getTemplateData,
  listSections,
  readPage,
  searchWiki,
} from "../api/endfieldWiki.js";
import { failure, replyWith, withTool } from "./toolRuntime.js";

const title = z.string().trim().min(1).max(240);

/** `ef_wiki_search` and `ef_wiki_page`. No I/O happens at registration. */
export function registerWikiTools(server: McpServer): void {
  server.tool(
    "ef_wiki_search",
    [
      "在线搜索英文 Wiki（endfield.wiki.gg）的页面，返回标题和摘要。",
      "用于查世界观设定和专有名词的英文写法。拿到准确标题后，用 ef_wiki_page 读正文。",
      "Wiki 是外部站点，内容以英文为主；本地游戏资料请用 ef_search。",
    ].join(" "),
    {
      query: title.describe(
        "搜索关键词，建议用英文，如「Endfield」或角色英文名。",
      ),
      mode: z
        .enum(["text", "title"])
        .default("text")
        .describe("text 全文搜索（默认）；title 只搜标题。"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .default(5)
        .describe("返回数量上限，默认 5。"),
      filter_technical: z
        .boolean()
        .default(true)
        .describe("是否过滤 Template、Module、Widget 等技术页面，默认 true。"),
    },
    withTool("ef_wiki_search", async (a) => {
      const result = await searchWiki(
        a.query,
        a.limit,
        a.mode,
        a.filter_technical,
      );
      if (!result.results.length)
        return replyWith(result, `No pages matched '${a.query}'.`);
      const body = result.results
        .map((r) => `**${r.title}**\n${r.snippet}`)
        .join("\n\n---\n\n");
      return replyWith(
        result,
        `# Search "${a.query}" (${result.totalHits} matches)\n${body}`,
      );
    }),
  );

  server.tool(
    "ef_wiki_page",
    [
      "读取英文 Wiki 页面（endfield.wiki.gg）。",
      "先用 sections 查章节编号，再用 read 和 section 读某一节；整页可能很长。",
    ].join(" "),
    {
      title: title.describe(
        "页面标题，须与 Wiki 完全一致（英文，区分大小写），来自 ef_wiki_search。",
      ),
      action: z
        .enum(["read", "sections", "links", "categories", "template"])
        .describe(
          "read 正文、sections 章节目录、links 链接、categories 分类、template 模板数据。",
        ),
      section: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("章节编号，来自 sections；仅用于 read。"),
      direction: z
        .enum(["outbound", "inbound"])
        .optional()
        .describe(
          "outbound 页面引用的链接（默认）；inbound 引用该页面的链接。仅用于 links。",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("links 返回数量上限，默认 30。仅用于 links。"),
    },
    withTool("ef_wiki_page", async (a) => {
      const only = (held: unknown, ...actions: string[]): boolean =>
        held !== undefined && !actions.includes(a.action);
      if (
        only(a.section, "read") ||
        only(a.direction, "links") ||
        only(a.limit, "links")
      ) {
        return failure(
          "section 仅用于 read；direction 和 limit 仅用于 links。",
        );
      }
      const none = (what: string): string =>
        `Page '${a.title}' has no ${what}.`;
      switch (a.action) {
        case "read": {
          const text = await readPage(a.title, a.section);
          return replyWith({ page: text }, text);
        }
        case "sections": {
          const sections = await listSections(a.title);
          return replyWith(
            { page: sections },
            sections.length
              ? sections
                  .map((s) => `[${s.index}] L${s.level} ${s.line}`)
                  .join("\n")
              : none("sections"),
          );
        }
        case "links": {
          const direction = a.direction ?? "outbound";
          const result = await getLinks(a.title, a.direction, a.limit);
          return replyWith(
            { page: result },
            result.links.length
              ? `# ${direction} links for '${a.title}' (${result.total} total${result.hasMore ? ", truncated" : ""})\n${result.links.map((l) => `- ${l}`).join("\n")}`
              : none(`${direction} links`),
          );
        }
        case "categories": {
          const categories = await getCategories(a.title);
          return replyWith(
            { page: categories },
            categories.length
              ? categories.map((c) => `- ${c}`).join("\n")
              : none("categories"),
          );
        }
        case "template": {
          const templates = await getTemplateData(a.title);
          const names = Object.keys(templates);
          return replyWith(
            { page: templates },
            names.length
              ? names
                  .map((name) => {
                    const lines = Object.entries(templates[name]!).map(
                      ([k, v]) =>
                        `  ${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`,
                    );
                    return `**${name}**\n${lines.join("\n")}`;
                  })
                  .join("\n\n")
              : none("template data"),
          );
        }
      }
    }),
  );
}
