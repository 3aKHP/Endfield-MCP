/**
 * Markdown rendering of a story page. The text and the structured rows of a
 * response carry the same content: each row becomes one line here, in the
 * same order, with nothing added and nothing left out.
 */

import type { StoryPage } from "./story.js";
import type { StoryRow } from "./storyRow.js";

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
      const text = row.mediaRefs
        ? `[图片消息 ${(row.mediaRefs as string[]).join(" / ")}]`
        : cell(row.body) || cell(row.label) || "[缺少正文]";
      return `${prefix}${time}${option}${speaker}${text}  \`${cell(row.src ?? row.missing ?? row.at)}\``;
    }
  }
}

/** The page as Markdown: a header, the notice once, the rows, and how to continue. */
export function renderStory(page: StoryPage, title: string): string {
  return [
    `# ${title} · ${page.scope} · ${page.offset}/${page.total}`,
    page.offset === 0 ? page.notice : "",
    ...page.rows.map(show),
    page.next
      ? `续读 cursor = ${page.next}`
      : `结束，待复核场景 ${page.reviewCount} ${(page.review ?? []).join("、")}`,
  ].join("\n");
}

/** Markdown for one scene read on its own (a dialogue tree or a chat thread). */
export function renderScene(
  rows: StoryRow[],
  header: string,
  offset: number,
  total: number,
): string {
  return [`# ${header} · ${offset}/${total}`, ...rows.map(show)].join("\n");
}
