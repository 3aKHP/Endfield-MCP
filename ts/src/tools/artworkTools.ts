/**
 * `ef_artwork` — the 9th MCP tool for querying and fetching game artwork
 * assets (`ADR-0006`, `docs/admin/artwork-workflow.md` §2).
 *
 * Interop hard rules:
 * - MUST NOT declare tool-level `outputSchema` (MCP SDK 1.32+ forces
 *   `structuredContent` whenever `outputSchema` is set).
 * - MUST NOT emit `structuredContent` (bypasses `replyWith` / `EF_STRUCTURED=1`
 *   so Codex `PreferStructured` never drops `ImageContent`).
 * - Single `get` returns at most one image.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ArtworkAccess, ArtworkListResponse } from "../artwork/access.js";
import { EXPECTED_GENERATION_RE } from "../artwork/constants.js";
import { replyTextOnly, replyWithImage, withTool } from "./toolRuntime.js";

const VALID_KINDS_BY_GROUP: Readonly<Record<string, ReadonlySet<string>>> = {
  character: new Set(["portrait", "potential"]),
  sns: new Set(["message_image"]),
  reading: new Set(["illustration"]),
};

function formatBytesKb(bytes: number): string {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(2)} MiB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function formatListMarkdown(res: ArtworkListResponse): string {
  const header = [
    `# 图片资产目录（代际 ${res.generation.slice(0, 12)}）`,
    `- 发布标签：\`${res.tag}\` · 完整代际：\`${res.generation}\``,
    `- 与当前文本快照配对状态：**${res.pairingStatus}**`,
    `- 命中总数：${res.total}（当前显示第 ${res.items.length ? res.offset + 1 : 0}–${res.offset + res.items.length} 条）`,
  ];

  if (res.items.length === 0) {
    return `${header.join("\n")}\n\n未找到匹配的图片作品。可放宽 query 或切换 group 后重试。`;
  }

  const rows = res.items.map(({ entry, readyVariants }) => {
    const dims = `${entry.source.width}×${entry.source.height}`;
    const flags: string[] = [];
    if (entry.variantHint) flags.push(entry.variantHint === "m" ? "男主版" : "女主版");
    if (entry.sequence) flags.push(`${entry.sequence.frameCount}帧代表图`);
    const ready = (["preview", "large", "original"] as const)
      .map(
        (v) =>
          `${v}:${readyVariants[v] ? "已就绪" : "未同步"}(${formatBytesKb(entry.variants[v].bytes)})`,
      )
      .join(" / ");
    return `- \`${entry.id}\` | ${entry.title}${flags.length ? `（${flags.join("，")}）` : ""} | ${entry.group}/${entry.kind} | ${dims} | ${ready}`;
  });

  const footer: string[] = [];
  if (res.nextOffset !== null) {
    footer.push(`下一页请传 \`offset: ${res.nextOffset}\`（\`limit: ${res.limit}\`）。`);
  }
  const firstId = res.items[0].entry.id;
  footer.push(
    `看图示例：\`ef_artwork(action="get", artwork_id="${firstId}", variant="large", expected_generation="${res.generation.slice(0, 12)}")\``,
  );
  return `${header.join("\n")}\n\n${rows.join("\n")}\n\n${footer.join("\n")}`;
}

/** Register `ef_artwork`. Performs zero I/O at registration time. */
export function registerArtworkTools(
  server: McpServer,
  artwork?: ArtworkAccess | null,
): void {
  server.tool(
    "ef_artwork",
    "查询并获取《明日方舟：终末地》游戏图片资产（干员全身立绘、干员潜能插画、通讯配图、文献与阅读物插图）。先用 action=\"list\" 按分类或关联对象（干员名、场景 ID、文献 ID）获取不透明 artwork_id 与元数据（不返回图片）；再用 action=\"get\" 传入 artwork_id 获取单张图片（默认 large 档 WebP；original 无损 PNG 主要用于本地存档与 CLI 导出，多数立绘原图超过在线内联上限）。单次 get 最多返回一张图片。",
    {
      action: z
        .enum(["list", "get"])
        .describe("操作（必填）：list=列出匹配作品的元数据与 artwork_id；get=按 artwork_id 获取单张图片。"),
      group: z
        .enum(["all", "character", "sns", "reading"])
        .optional()
        .describe("仅 action=list 生效：筛选资产分组，默认 all。"),
      kind: z
        .enum(["portrait", "potential", "message_image", "illustration"])
        .optional()
        .describe("仅 action=list 生效：按子类型细筛；与 group 同时传入时须属于同一分组。"),
      query: z
        .string()
        .max(120)
        .optional()
        .describe("仅 action=list 生效：按干员中文/英文名、charId、场景 ID、文献/正文引用或标题关键词筛选。"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("仅 action=list 生效：单页条数上限，默认 20，最大 50。"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("仅 action=list 生效：分页偏移，默认 0。"),
      artwork_id: z
        .string()
        .max(160)
        .optional()
        .describe("仅 action=get 必填：由 action=list 或文本工具引用提示返回的不透明标识，原样回传。"),
      variant: z
        .enum(["large", "preview", "original"])
        .optional()
        .describe("仅 action=get 生效：图片档位。large=长边≤1024px WebP（默认）；preview=长边≤256px WebP；original=原始分辨率无损 PNG。"),
      expected_generation: z
        .string()
        .max(64)
        .optional()
        .describe("仅 action=get 可选：校验当前激活图片代际（或前缀）是否与 list 阶段一致。"),
    },
    withTool("ef_artwork", async (args) => {
      // Strict bidirectional mutual-exclusion validation
      if (args.action === "list") {
        if (
          args.artwork_id !== undefined ||
          args.variant !== undefined ||
          args.expected_generation !== undefined
        ) {
          return replyTextOnly(
            "参数冲突：action=\"list\" 不接受 artwork_id、variant 或 expected_generation。",
            true,
          );
        }
        if (
          args.group &&
          args.group !== "all" &&
          args.kind &&
          !VALID_KINDS_BY_GROUP[args.group]?.has(args.kind)
        ) {
          return replyTextOnly(
            `参数冲突：分组 ${args.group} 不包含子类型 ${args.kind}。`,
            true,
          );
        }

        if (!artwork || artwork.status.state === "off") {
          return replyTextOnly(
            "图片资产功能当前处于关闭状态（EF_ARTWORK_MODE=off）。如需启用，请先执行 `endfield-mcp artwork sync` 并在配置中设置 `EF_ARTWORK_MODE=sync`。",
            false,
          );
        }
        if (artwork.status.state === "unavailable") {
          return replyTextOnly(
            `图片资产暂不可用：${artwork.status.reason}。请先运行 \`${artwork.status.retryHint}\`。`,
            false,
          );
        }

        const listed = artwork.listArtworks({
          group: args.group ?? "all",
          kind: args.kind,
          query: args.query,
          limit: args.limit ?? 20,
          offset: args.offset ?? 0,
        });
        return replyTextOnly(formatListMarkdown(listed), false);
      }

      // action === "get"
      if (
        args.group !== undefined ||
        args.kind !== undefined ||
        args.query !== undefined ||
        args.limit !== undefined ||
        args.offset !== undefined
      ) {
        return replyTextOnly(
          "参数冲突：action=\"get\" 不接受 group、kind、query、limit 或 offset。",
          true,
        );
      }
      if (!args.artwork_id || args.artwork_id.trim().length === 0) {
        return replyTextOnly(
          "缺少必填参数 artwork_id。请先调用 ef_artwork(action=\"list\") 获取作品标识。",
          true,
        );
      }
      let expectedGeneration: string | undefined;
      if (args.expected_generation !== undefined) {
        const trimmed = args.expected_generation.trim();
        if (!EXPECTED_GENERATION_RE.test(trimmed)) {
          return replyTextOnly(
            "参数无效：expected_generation 必须是 6–64 位十六进制代际标识或其前缀（不能包含空白或非十六进制字符）。",
            true,
          );
        }
        expectedGeneration = trimmed.toLowerCase();
      }
      if (!artwork) {
        return replyTextOnly(
          "图片资产功能当前处于关闭状态（EF_ARTWORK_MODE=off）。",
          false,
        );
      }

      const outcome = await artwork.getArtworkImage({
        artworkId: args.artwork_id.trim(),
        variant: args.variant ?? "large",
        expectedGeneration,
      });
      if (!outcome.ok) {
        return replyTextOnly(outcome.message, outcome.isError);
      }

      const vMeta = outcome.entry.variants[outcome.variant];
      const lines = [
        `**${outcome.entry.title}**（\`${outcome.entry.id}\`）`,
        `- 档位：\`${outcome.variant}\`（${outcome.mime}，${vMeta.width}×${vMeta.height}，${formatBytesKb(outcome.bytes)}）`,
        `- 代际：\`${outcome.generation.slice(0, 12)}\`（发布 \`${outcome.tag}\`）`,
      ];
      if (outcome.entry.sequence) {
        lines.push(
          `- 序列说明：共 ${outcome.entry.sequence.frameCount} 帧（代表帧 #${outcome.entry.sequence.representativeFrame}）`,
        );
      }
      if (outcome.largeWarning) {
        lines.push(
          "- 体积提示：当前图片超过 700 KB；如上下文受限，可改用 `variant=\"preview\"` 或 `variant=\"large\"`。",
        );
      }
      return replyWithImage(lines.join("\n"), {
        data: outcome.base64,
        mimeType: outcome.mime,
      });
    }),
  );
}
