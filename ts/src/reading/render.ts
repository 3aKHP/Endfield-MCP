/**
 * Markdown rendering of a story page. The text and the structured rows of a
 * response carry the same content: each row becomes one line here, in the
 * same order, with nothing added and nothing left out.
 */

import type { OpenTarget } from "./openers.js";
import type { StoryPage } from "./story.js";
import type { StoryRow } from "./storyRow.js";
import type { SnsChoice } from "./types.js";

const cell = (value: unknown): string =>
  value === undefined || value === null ? "" : String(value);

function show(row: StoryRow): string {
  switch (row.kind) {
    case "quest": {
      const marks = [
        row.offPath ? "（另列）" : "",
        row.parallelGroup ? "（并行）" : "",
        row.unresolvedOrder ? "（顺序未定）" : "",
      ].join("");
      const items = row.objectives as Array<Record<string, unknown>>;
      const objectives = [
        row.description,
        ...items.flatMap((o) => [
          cell(o.label),
          ...((o.alternatives as Array<string | null> | undefined) ?? []).map(
            cell,
          ),
        ]),
      ];
      return `\n## ${cell(row.title)} · ${cell(row.id)}${marks}\n${objectives.filter(Boolean).join(" / ")}`;
    }
    case "scene": {
      const note = row.note
        ? ` · 导读 ${(row.note as { reason: string }).reason}`
        : "";
      const choices =
        Array.isArray(row.choices) && row.choices.length
          ? ` ${JSON.stringify(row.choices)}`
          : "";
      return `\n### ${cell(row.id)} · ${cell(row.section)}${note} · ${cell(row.status)}${choices}`;
    }
    default: {
      const prefix =
        row.kind === "alternative"
          ? `[其他分支 ${cell(row.scene)} ${JSON.stringify(row.via ?? row.picks)}] `
          : row.kind === "unmapped"
            ? `[未定位 ${cell(row.scene)}] `
            : "";
      const time = row.start !== undefined ? `[${cell(row.start)}s] ` : "";
      const option = row.option || row.sourceKind === "option" ? "[选项] " : "";
      const speaker = row.actor ? `${cell(row.actor)}　` : "";
      const media =
        Array.isArray(row.mediaRefs) && row.mediaRefs.length > 0
          ? `[图片消息 ${(row.mediaRefs as string[]).join(" / ")}]`
          : "";
      const content = cell(row.body) || cell(row.label);
      const text = media
        ? content
          ? `${media} ${content}`
          : media
        : content || "[缺少正文]";
      return `${prefix}${time}${option}${speaker}${text}  \`${cell(row.src ?? row.missing ?? row.at)}\``;
    }
  }
}

/** The page as Markdown: a header, the notice once, the rows, and how to continue. */
export function renderStory(
  page: StoryPage,
  title: string,
  cont?: OpenTarget,
): string {
  const footer = page.next
    ? [
        `续读 cursor = ${page.next}`,
        ...(cont ? [`下次调用：${JSON.stringify(cont)}`] : []),
      ].join("\n")
    : `结束，待复核场景 ${page.reviewCount} ${(page.review ?? []).join("、")}`;
  return [
    `# ${title} · ${page.scope} · ${page.offset}/${page.total}`,
    page.offset === 0 ? page.notice : "",
    ...page.rows.map(show),
    footer,
  ].join("\n");
}

/** Input fields `renderScene` reads from already-computed `SceneData`. */
export interface RenderSceneInput {
  kind: "chat" | "scene";
  target: string;
  lang: string;
  offset: number;
  total: number;
  rows: StoryRow[];
  next: string | null;
  continue?: OpenTarget;
  status?: unknown;
  choices?: unknown;
  via?: unknown;
  picks?: unknown;
  preferred?: unknown;
  gaps?: unknown;
  detached?: unknown;
  at?: unknown;
}

const MAX_INLINE_CANDIDATES = 12;
const MAX_INLINE_PATH = 12;

function sceneStatusLine(data: RenderSceneInput): string {
  const status = cell(data.status);
  switch (status) {
    case "leaf":
      return data.next ? "状态：leaf（继续阅读当前分支）" : "状态：leaf（已到当前分支末尾）";
    case "end":
      return data.next ? "状态：end（继续阅读当前路径）" : "状态：end（已结束）";
    case "records":
      return data.next ? "状态：records（表格记录，继续翻页）" : "状态：records（表格记录，无分支）";
    case "fork":
      return data.next
        ? "状态：fork（当前路径末尾有分支，翻至末页后选择）"
        : "状态：fork（遇到分支，需选择后继节点 via）";
    case "choose":
      return data.next
        ? "状态：choose（当前路径末尾有选择，翻至末页后选择）"
        : "状态：choose（等待选择，需选择选项序号 picks）";
    case "cycle":
      return `状态：cycle（检测到循环，停止于节点 ${cell(data.at)}）`;
    case "no-entry":
      return "状态：no-entry（暂时无法定位：对话图无可用入口）";
    case "missing":
      return "状态：missing（缺失：未找到该场景或无可用记录）";
    default:
      return status ? `状态：${status}` : "";
  }
}

function sceneCall(
  data: RenderSceneInput,
  choices: Array<{ id: string; via?: string[]; picks?: number[] }>,
): string {
  return JSON.stringify({
    tool: "ef_story",
    arguments: {
      kind: data.kind,
      target: data.target,
      ...(data.lang !== "CN" ? { lang: data.lang } : {}),
      choices,
    },
  });
}

function renderSceneFooter(data: RenderSceneInput): string[] {
  if (data.next && data.continue) {
    const lines = [
      `续读下一页：调用 \`${data.continue.tool}\`，参数：`,
      "```json",
      JSON.stringify(data.continue.arguments),
      "```",
    ];
    if (
      (data.status === "fork" || data.status === "choose") &&
      Array.isArray(data.choices) &&
      data.choices.length > 0
    ) {
      lines.push("提示：本路径末尾存在分支，翻至末页后展示可选动作。");
    }
    return lines;
  }

  const status = cell(data.status);
  const rawChoices = Array.isArray(data.choices) ? data.choices : [];

  if (status === "fork" && rawChoices.length > 0) {
    const candidates = rawChoices.map((c) => cell(c));
    const baseVia = Array.isArray(data.via)
      ? data.via.map((v) => cell(v))
      : [];
    const inline =
      baseVia.length <= MAX_INLINE_PATH &&
      candidates.length <= MAX_INLINE_CANDIDATES;
    const lines = [
      `分支选择（共 ${candidates.length} 个后继；对话树未记录选项文字与后继节点的对应关系，请勿按序号猜测，cursor 已清除）：`,
    ];
    if (inline) {
      for (const nextId of candidates) {
        const call = sceneCall(data, [{ id: data.target, via: [...baseVia, nextId] }]);
        lines.push(`- 后继 \`${nextId}\`：\`${call}\``);
      }
    } else {
      lines.push(`当前已选 via 前缀：${JSON.stringify(baseVia)}`);
      lines.push(`可选后继节点：${candidates.join("、")}`);
      lines.push(
        `调用模板：将 \`ef_story\` 的 \`choices\` 设为 \`[{"id":${JSON.stringify(data.target)},"via":[...当前已选 via, "<候选ID>"]}]\`（不传 \`cursor\`）。`,
      );
      lines.push(
        `示例（后继 \`${candidates[0]}\`）：\`${sceneCall(data, [{ id: data.target, via: [...baseVia, candidates[0]!] }])}\``,
      );
    }
    return lines;
  }

  if (status === "choose" && rawChoices.length > 0) {
    const options = rawChoices as SnsChoice[];
    const basePicks = Array.isArray(data.picks)
      ? data.picks.filter((n): n is number => typeof n === "number")
      : [];
    const inline =
      basePicks.length <= MAX_INLINE_PATH &&
      options.length <= MAX_INLINE_CANDIDATES;
    const lines = [
      `分支选择（共 ${options.length} 个选项，节点 ${cell(data.at)}；编号与选项文字已精确对应，cursor 已清除）：`,
    ];
    if (inline) {
      options.forEach((opt, i) => {
        const pick = i + 1;
        const call = sceneCall(data, [
          { id: data.target, picks: [...basePicks, pick] },
        ]);
        lines.push(
          `- 选项 ${pick}「${cell(opt.label)}」（${cell(opt.id)} → ${cell(opt.to)}）：\`${call}\``,
        );
      });
    } else {
      lines.push(`当前已选 picks 前缀：${JSON.stringify(basePicks)}`);
      options.forEach((opt, i) => {
        lines.push(
          `- ${i + 1}. 「${cell(opt.label)}」（${cell(opt.id)} → ${cell(opt.to)}）`,
        );
      });
      lines.push(
        `调用模板：将 \`ef_story\` 的 \`choices\` 设为 \`[{"id":${JSON.stringify(data.target)},"picks":[...当前已选 picks, <序号>]}]\`（不传 \`cursor\`）。`,
      );
      lines.push(
        `示例（选项 1）：\`${sceneCall(data, [{ id: data.target, picks: [...basePicks, 1] }])}\``,
      );
    }
    return lines;
  }

  if (status === "leaf" || status === "end" || status === "records") {
    return [`已结束（状态 ${status}，共 ${data.total} 行，无后续页或分支）。`];
  }
  return [`无继续游标（状态 ${status || "unknown"}，共 ${data.total} 行）。`];
}

/** Markdown for one scene read on its own (a dialogue tree or a chat thread). */
export function renderScene(data: RenderSceneInput, header: string): string {
  const langTag = data.lang !== "CN" ? ` · ${data.lang}` : "";
  const lines: string[] = [`# ${header} · ${data.offset}/${data.total}${langTag}`];

  const statusLine = sceneStatusLine(data);
  if (statusLine) lines.push(statusLine);

  const via = Array.isArray(data.via) ? data.via.map((v) => cell(v)) : [];
  const picks = Array.isArray(data.picks) ? data.picks : [];
  if (via.length > 0) lines.push(`已选路径：via=${JSON.stringify(via)}`);
  if (picks.length > 0) lines.push(`已选路径：picks=${JSON.stringify(picks)}`);

  const preferred = data.preferred as
    | { via: string[]; alternatives: string[] }
    | undefined;
  if (preferred && Array.isArray(preferred.via) && Array.isArray(preferred.alternatives)) {
    lines.push(
      `默认入口：via=${JSON.stringify(preferred.via)}；其他入口（未展开）：${preferred.alternatives.join("、")}（如需查看可传入对应 via）`,
    );
  }

  const gaps = Array.isArray(data.gaps) ? data.gaps.map((g) => cell(g)) : [];
  if (gaps.length > 0) lines.push(`缺失资源/轨道：${gaps.join("、")}`);

  if (typeof data.detached === "number" && data.detached > 0) {
    lines.push(`游离节点：${data.detached}`);
  }

  lines.push(...data.rows.map(show));
  lines.push(...renderSceneFooter(data));
  return lines.join("\n");
}
