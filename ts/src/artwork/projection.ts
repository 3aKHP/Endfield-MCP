/**
 * Post-pagination, pre-output read-only display projections for linking
 * existing text tools (`ef_character`, `ef_story`, `ef_document`) to
 * `ef_artwork` without ever mutating cached `StoryRow`s, page budgets, or
 * reading cursors (`docs/admin/artwork-workflow.md` §3.2–§3.3).
 */
import type { CharacterResult } from "../reading/queries/character.js";
import type { DocumentResult } from "../reading/queries/document.js";
import type { SceneData, StoryData } from "../reading/queries/story.js";
import type { ArtworkAccess, PairingStatus } from "./access.js";
import type { ArtworkEntry } from "./contract.js";

/** Independent display-projection budgets (never encroach on body/cursor budgets). */
export const MAX_PROJECTION_REFS = 10;
export const MAX_PROJECTION_BYTES = 1_500;

/** Paired `<image ...>...</image>` matcher — strictly ignores `<image=...>` inline emoji markers. */
const PAIRED_IMAGE_TAG_RE = /<image(?:\s+[^>]*)?>([^<>]+)<\/image>/g;

export interface CharacterArtworkProjection {
  pairingStatus: PairingStatus;
  count: number;
  queryHint: string;
  ids?: string[];
}

function appendWithinBudget(base: string, header: string, lines: string[], moreHint: string): string {
  if (lines.length === 0) return base;
  const enc = new TextEncoder();
  const kept: string[] = [];
  let truncated = false;

  const build = (items: string[], withMore: boolean): string =>
    `\n\n${header}\n${items.join("\n")}${withMore ? `\n${moreHint}` : ""}`;

  for (const line of lines) {
    if (kept.length >= MAX_PROJECTION_REFS) {
      truncated = true;
      break;
    }
    const candidate = build([...kept, line], true);
    if (enc.encode(candidate).length > MAX_PROJECTION_BYTES) {
      truncated = true;
      break;
    }
    kept.push(line);
  }

  if (kept.length === 0) return base;
  const suffix = build(kept, truncated);
  if (enc.encode(suffix).length > MAX_PROJECTION_BYTES) return base;
  return base + suffix;
}

/**
 * Project optional `artwork` metadata into a shallow clone of `ef_character(basic)`
 * JSON result. Never appends free text outside JSON and never mutates the input.
 */
export function projectCharacterBasic(
  result: CharacterResult,
  artwork?: ArtworkAccess | null,
): CharacterResult {
  if (!artwork || artwork.status.state !== "ready" || result.kind !== "basic") {
    return result;
  }
  const pairingStatus = artwork.pairingStatus;
  if (pairingStatus === "conflict") {
    return {
      ...result,
      artwork: {
        pairingStatus,
        count: 0,
        queryHint: `ef_artwork(action="list", group="character", query=${JSON.stringify(result.id)})`,
      } satisfies CharacterArtworkProjection,
    };
  }
  const hits = artwork.findCharacterArtworks(result.id);
  if (hits.length === 0) return result;

  const proj: CharacterArtworkProjection = {
    pairingStatus,
    count: hits.length,
    queryHint: `ef_artwork(action="list", group="character", query=${JSON.stringify(result.id)})`,
    ...(pairingStatus === "verified"
      ? { ids: hits.slice(0, MAX_PROJECTION_REFS).map((h) => h.id) }
      : {}),
  };
  return { ...result, artwork: proj };
}

/**
 * Post-pagination display projection for `ef_story` (covers both single-scene
 * `kind="chat"` where scene ID is `data.target` and mission/appendix pages
 * where each SNS row carries `row.scene` + `row.at` + `row.mediaRefs`).
 * Never touches `data.rows`, pagination boundaries, or `data.next` cursor.
 */
export function projectStoryPage(
  data: StoryData | SceneData,
  markdown: string,
  artwork?: ArtworkAccess | null,
): string {
  if (!artwork || artwork.status.state !== "ready") return markdown;
  const pairingStatus = artwork.pairingStatus;
  if (pairingStatus === "conflict") return markdown;

  const rows = Array.isArray(data.rows) ? data.rows : [];
  const defaultScene = data.kind === "chat" ? data.target : null;
  const found: Array<{ ref: string; entries: ArtworkEntry[] }> = [];
  const seenIds = new Set<string>();
  let anyMediaRow = false;

  for (const row of rows) {
    const rawRefs = row.mediaRefs;
    if (!Array.isArray(rawRefs) || rawRefs.length === 0) continue;
    const scene = typeof row.scene === "string" && row.scene ? row.scene : defaultScene;
    const at = typeof row.at === "string" && row.at ? row.at : null;
    if (!scene || !at) continue;
    anyMediaRow = true;

    for (const r of rawRefs) {
      if (typeof r !== "string" || !r.trim()) continue;
      const entries = artwork.findSnsArtworks(scene, at, r.trim());
      if (entries.length > 0) {
        const fresh = entries.filter((e) => !seenIds.has(e.id));
        if (fresh.length > 0) {
          for (const e of fresh) seenIds.add(e.id);
          found.push({ ref: r.trim(), entries: fresh });
        }
      }
    }
  }

  if (!anyMediaRow) return markdown;
  if (pairingStatus === "unverified") {
    return appendWithinBudget(
      markdown,
      "### 关联通讯配图提示",
      ["- 图片快照与当前文本未核验同版，可用 `ef_artwork(action=\"list\", group=\"sns\")` 独立浏览。"],
      "",
    );
  }
  if (found.length === 0) return markdown;

  const lines: string[] = [];
  for (const item of found) {
    for (const e of item.entries) {
      lines.push(`- \`${e.id}\`（${e.title}，来源 \`${item.ref}\`）`);
    }
  }
  return appendWithinBudget(
    markdown,
    "### 关联通讯配图（可用 ef_artwork action=\"get\" 查看）",
    lines,
    "- 其余图片请调用 `ef_artwork(action=\"list\", group=\"sns\")` 查看。",
  );
}

function collectPairedImageTags(text: string): string[] {
  const out: string[] = [];
  PAIRED_IMAGE_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PAIRED_IMAGE_TAG_RE.exec(text)) !== null) {
    const inner = m[1]?.trim();
    if (inner) out.push(inner);
  }
  return out;
}

/**
 * Post-pagination display projection for `ef_document` across all three
 * illustration-bearing entry kinds: `lore`, `scene`, and `text`.
 * Only matches paired `<image ...>...</image>` tags (never `<image=...>`).
 */
export function projectDocumentOutput(
  result: DocumentResult,
  rendered: string,
  artwork?: ArtworkAccess | null,
): string {
  if (!artwork || artwork.status.state !== "ready") return rendered;
  if (result.kind !== "lore" && result.kind !== "scene" && result.kind !== "text") {
    return rendered;
  }
  const pairingStatus = artwork.pairingStatus;
  if (pairingStatus === "conflict") return rendered;

  const rawTags = new Set<string>();
  const textKeys = new Set<string>();

  if (result.kind === "lore") {
    const body = typeof result.body === "string" ? result.body : "";
    for (const tag of collectPairedImageTags(body)) rawTags.add(tag);
  } else if (result.kind === "scene") {
    for (const row of result.rows) {
      if (typeof row.text === "string") {
        for (const tag of collectPairedImageTags(row.text)) rawTags.add(tag);
      }
      if (typeof row.k === "string" && row.k) textKeys.add(row.k);
    }
  } else if (result.kind === "text") {
    textKeys.add(result.target);
    const translations = result.translations as Record<string, unknown> | undefined;
    if (translations && typeof translations === "object") {
      for (const val of Object.values(translations)) {
        if (typeof val === "string") {
          for (const tag of collectPairedImageTags(val)) rawTags.add(tag);
        }
      }
    }
  }

  if (rawTags.size === 0 && textKeys.size === 0) return rendered;

  const hits: ArtworkEntry[] = [];
  const seen = new Set<string>();
  for (const tag of rawTags) {
    for (const e of artwork.findReadingByRawTag(tag)) {
      if (!seen.has(e.id)) {
        seen.add(e.id);
        hits.push(e);
      }
    }
  }
  for (const key of textKeys) {
    for (const e of artwork.findReadingByTextKey(key)) {
      if (!seen.has(e.id)) {
        seen.add(e.id);
        hits.push(e);
      }
    }
  }

  if (rawTags.size === 0 && hits.length === 0) return rendered;

  // For JSON-serialized `scene`/`text` (no markdown), avoid breaking JSON parse!
  if (!result.markdown) {
    return rendered;
  }

  if (pairingStatus === "unverified") {
    return appendWithinBudget(
      rendered,
      "### 关联插图提示",
      ["- 图片快照与当前文本未核验同版，可用 `ef_artwork(action=\"list\", group=\"reading\")` 独立浏览。"],
      "",
    );
  }
  if (hits.length === 0) return rendered;

  const lines = hits.map(
    (e) =>
      `- \`${e.id}\`（${e.title}${e.variantHint ? ` · ${e.variantHint === "m" ? "男主版" : "女主版"}` : ""}${e.sequence ? ` · ${e.sequence.frameCount}帧代表图` : ""}）`,
  );
  return appendWithinBudget(
    rendered,
    "### 关联插图（可用 ef_artwork action=\"get\" 查看）",
    lines,
    "- 其余插图请调用 `ef_artwork(action=\"list\", group=\"reading\")` 查看。",
  );
}

/**
 * JSON-safe artwork attachment for `ef_document` kinds that serialize as JSON
 * (`scene` and `text`) so JSON responses remain strictly valid JSON while
 * surfacing verified illustration IDs without altering `rows` or pagination.
 */
export function projectDocumentData(
  result: DocumentResult,
  artwork?: ArtworkAccess | null,
): DocumentResult {
  if (!artwork || artwork.status.state !== "ready") return result;
  if (result.kind !== "scene" && result.kind !== "text") return result;
  const pairingStatus = artwork.pairingStatus;
  if (pairingStatus === "conflict") return result;

  const rawTags = new Set<string>();
  const textKeys = new Set<string>();
  if (result.kind === "scene") {
    for (const row of result.rows) {
      if (typeof row.text === "string") {
        for (const tag of collectPairedImageTags(row.text)) rawTags.add(tag);
      }
      if (typeof row.k === "string" && row.k) textKeys.add(row.k);
    }
  } else {
    textKeys.add(result.target);
    const translations = result.translations as Record<string, unknown> | undefined;
    if (translations && typeof translations === "object") {
      for (const val of Object.values(translations)) {
        if (typeof val === "string") {
          for (const tag of collectPairedImageTags(val)) rawTags.add(tag);
        }
      }
    }
  }

  const hits: ArtworkEntry[] = [];
  const seen = new Set<string>();
  for (const tag of rawTags) {
    for (const e of artwork.findReadingByRawTag(tag)) {
      if (!seen.has(e.id)) {
        seen.add(e.id);
        hits.push(e);
      }
    }
  }
  for (const key of textKeys) {
    for (const e of artwork.findReadingByTextKey(key)) {
      if (!seen.has(e.id)) {
        seen.add(e.id);
        hits.push(e);
      }
    }
  }
  if (hits.length === 0) return result;

  return {
    ...result,
    artwork: {
      pairingStatus,
      count: hits.length,
      ...(pairingStatus === "verified"
        ? { ids: hits.slice(0, MAX_PROJECTION_REFS).map((e) => e.id) }
        : { queryHint: 'ef_artwork(action="list", group="reading")' }),
    },
  };
}
