/**
 * Story tools: continuous reading, the timeline behind it, and characters.
 * `ef_story` and `ef_timeline` resolve their target the same way. Each one
 * validates its arguments with a zod schema, delegates to one query in
 * `reading/queries/`, and returns the result as text (and, with
 * `EF_STRUCTURED=1`, as structured content).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ArtworkAccess } from "../artwork/access.js";
import { projectCharacterBasic, projectStoryPage } from "../artwork/projection.js";
import { LANGUAGES } from "../data/languages.js";
import type { ReadingAccess } from "../reading/access.js";
import {
  characterSection,
  CHARACTER_SECTIONS,
} from "../reading/queries/character.js";
import {
  readStory,
  readTimeline,
  type ScopeKind,
  type StoryKind,
  type StoryParams,
} from "../reading/queries/story.js";
import { CursorError } from "../reading/story.js";
import type { StoryChoice } from "../reading/storyRow.js";
import { failure, reply, replyWith, withTool } from "./toolRuntime.js";

const id = z.string().trim().min(1).max(240);
const offset = z.number().int().min(0).max(10_000_000).default(0);
const lang = z.enum(LANGUAGES).default("CN");

const choice = z.object({
  id,
  picks: z.array(z.number().int().min(1).max(512)).max(512).optional(),
  via: z.array(z.string().min(1).max(32)).max(100).optional(),
});

const PAGING =
  "分页：把 continue 原样作为下一次调用，或把 next 传给 offset。";

/** The call that starts the same reading over from its first page. */
function restart(p: StoryParams): string {
  return JSON.stringify({
    tool: "ef_story",
    arguments: {
      kind: p.kind,
      target: p.target,
      ...(p.guide ? { guide: true } : {}),
      ...(p.appendix ? { appendix: true } : {}),
      ...(p.choices.length ? { choices: p.choices } : {}),
      ...(p.lang !== "CN" ? { lang: p.lang } : {}),
    },
  });
}

/** `ef_story`, `ef_timeline` and `ef_character`. No I/O happens at registration. */
export function registerStoryTools(
  server: McpServer,
  access: ReadingAccess,
  artwork?: ArtworkAccess | null,
): void {
  server.tool(
    "ef_story",
    [
      "定位剧情并连续阅读，默认返回 Markdown。",
      "kind=main 传版本号（如 1.1），invitation 传干员名，mission 传任务名或 ID；chat 传通讯 ID，scene 传对话 ID（可用 lang 选语言）。",
      "剧情分页：把 next 原样放入 cursor，其余参数保持不变。",
      "分支：通讯用 picks（从 1 起的选择序号），对话树用 via（后继节点 ID）。返回 candidates 时，从中选一个按其 open 调用。",
    ].join(" "),
    {
      kind: z
        .enum(["main", "invitation", "mission", "chat", "scene"])
        .describe("阅读对象的定位方式。"),
      target: id.describe("版本号、干员名、任务名或 ID、通讯 ID、对话 ID。"),
      cursor: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe(
          "上一页返回的 next；任务、路径或数据代际改变后会被拒绝，此时从首页重新开始。",
        ),
      guide: z
        .boolean()
        .default(false)
        .describe("加入人工导读建议。只补充编排，不改变原始证据。"),
      appendix: z
        .boolean()
        .default(false)
        .describe("在末尾补上其他分支才能读到的文本和表中余项。"),
      choices: z
        .array(choice)
        .max(128)
        .default([])
        .describe("为分支场景指定的路径。每个场景只能给 picks 或 via 之一。"),
      lang,
    },
    withTool("ef_story", (a) => {
      const params: StoryParams = {
        kind: a.kind as StoryKind,
        target: a.target,
        cursor: a.cursor,
        guide: a.guide,
        appendix: a.appendix,
        choices: a.choices as StoryChoice[],
        lang: a.lang,
      };
      try {
        const result = readStory(access, params);
        return result.kind === "choice"
          ? reply(result.data)
          : replyWith(
              result.data,
              projectStoryPage(result.data, result.markdown, artwork),
            );
      } catch (err) {
        if (err instanceof CursorError)
          return failure(
            `${err.message}。请从首页重新开始：${restart(params)}`,
          );
        throw err;
      }
    }),
  );

  server.tool(
    "ef_timeline",
    [
      "查任务步骤、场景归属及其依据。",
      "primary 按任务主路径列出步骤、直接引用（refs）和线索（candidates），并给出每个场景的打开方式；unplaced 列出未挂到主路径的资源。",
      "candidates 只是线索，不保证触发；refs 才是任务定义中的引用。" + PAGING,
    ].join(" "),
    {
      kind: z
        .enum(["main", "invitation", "mission"])
        .describe("与 ef_story 相同的定位方式。"),
      target: id.describe("版本号、干员名、任务名或 ID。"),
      section: z
        .enum(["primary", "unplaced"])
        .default("primary")
        .describe("primary 为主路径步骤；unplaced 为未定位到步骤的资源。"),
      offset,
    },
    withTool("ef_timeline", (a) =>
      reply(
        readTimeline(access, {
          kind: a.kind as ScopeKind,
          target: a.target,
          section: a.section,
          offset: a.offset,
        }).data,
      ),
    ),
  );

  server.tool(
    "ef_character",
    [
      "按干员名或 ID 查基本信息、档案、语音及相关任务。",
      "basic 返回职业、稀有度、武器、声优等；archives 与 voices 返回条目及解锁条件；stories 列出提到该干员的任务和邀约范围。",
      "stories 中的任务可能只是提到名字，不能证明出场。" + PAGING,
    ].join(" "),
    {
      name: id.describe("干员名（中英文均可）或 ID，如「提弗洛斯」。"),
      section: z
        .enum(CHARACTER_SECTIONS)
        .describe(
          "basic 基本信息、archives 档案、voices 语音、stories 相关任务。",
        ),
      lang,
      offset,
    },
    withTool("ef_character", (a) =>
      reply(
        projectCharacterBasic(
          characterSection(access, {
            name: a.name,
            section: a.section,
            lang: a.lang,
            offset: a.offset,
          }),
          artwork,
        ),
      ),
    ),
  );
}
