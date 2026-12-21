/**
 * Post-pagination, pre-output read-only display projections for linking
 * existing text tools (`ef_character`, `ef_story`, `ef_document`) to
 * `ef_artwork` without ever mutating cached `StoryRow`s, page budgets, or
 * reading cursors (`docs/admin/artwork-workflow.md` §3.2–§3.3).
 */
import { getLoreContentId } from "../data/worldviewDocuments.js";
import type { CharacterResult } from "../reading/queries/character.js";
import type { DocumentResult } from "../reading/queries/document.js";
import type { SceneData, StoryData } from "../reading/queries/story.js";
import type { ArtworkAccess, PairingStatus } from "./access.js";
import type { ArtworkEntry } from "./contract.js";

/** Independent display-projection budgets (never encroach on body/cursor budgets). */
export const MAX_PROJECTION_REFS = 10;
export const MAX_PROJECTION_BYTES = 1_500;

/** Paired `<image ...>...</image>` matcher — strict O(n) linear-time, ignores `<image=...>` emoji markers. */
const PAIRED_IMAGE_TAG_RE = /<image(?:\s[^<>]*)?>([^<>]+)<\/image>/g;
const UTF8 = new TextEncoder();

export interface ArtworkJsonProjection {
  pairingStatus: PairingStatus;
  count: number;
  queryHint?: string;
  ids?: string[];
  truncated?: boolean;
  hint?: string;
}

export interface CharacterArtworkProjection extends ArtworkJsonProjection {
  queryHint: string;
}

function utf8Bytes(text: string): number {
  return UTF8.encode(text).length;
}

function appendWithinBudget(
  base: string,
  header: string,
  lines: string[],
  moreHint: string,
): string {
  if (lines.length === 0) return base;
  const kept: string[] = [];
  let truncated = false;

  const build = (items: string[], withMore: boolean): string =>
    `\n\n${header}\n${items.join("\n")}${withMore && moreHint ? `\n${moreHint}` : ""}`;

  for (const line of lines) {
    if (kept.length >= MAX_PROJECTION_REFS) {
      truncated = true;
      break;
    }
    const candidate = build([...kept, line], true);
    if (utf8Bytes(candidate) > MAX_PROJECTION_BYTES) {
      truncated = true;
      break;
    }
    kept.push(line);
  }

  if (kept.length === 0) return base;
  const suffix = build(kept, truncated);
  if (utf8Bytes(suffix) > MAX_PROJECTION_BYTES) return base;
  return base + suffix;
}

function jsonDeltaBytes(
  baseObj: Record<string, unknown>,
  baseBytes: number,
  propName: string,
  value: unknown,
): number {
  return (
    Buffer.byteLength(JSON.stringify({ ...baseObj, [propName]: value }), "utf8") -
    baseBytes
  );
}

/**
 * Cap an optional JSON artwork projection so the exact serialized UTF-8 delta
 * `bytes(JSON.stringify({ ...baseObj, [propName]: candidate })) - bytes(JSON.stringify(baseObj))`
 * never exceeds `MAX_PROJECTION_BYTES` (including property key, quotes, colon,
 * comma, and truncation metadata). Returns `null` when even the minimal
 * projection would exceed the budget.
 */
function capJsonProjection<T extends ArtworkJsonProjection>(
  baseObj: Record<string, unknown>,
  propName: string,
  base: T,
  allIds: string[] | undefined,
  truncatedHint: string,
): T | null {
  const baseBytes = Buffer.byteLength(JSON.stringify(baseObj), "utf8");
  const fits = (candidate: T): boolean =>
    jsonDeltaBytes(baseObj, baseBytes, propName, candidate) <= MAX_PROJECTION_BYTES;

  if (!allIds) {
    return fits(base) ? base : null;
  }
  if (allIds.length <= MAX_PROJECTION_REFS) {
    const full = { ...base, ids: allIds };
    if (fits(full)) return full;
  }
  const kept: string[] = [];
  const cap = Math.min(allIds.length, MAX_PROJECTION_REFS);
  for (let i = 0; i < cap; i++) {
    const candidate = {
      ...base,
      ids: [...kept, allIds[i]!],
      truncated: true,
      hint: truncatedHint,
    };
    if (!fits(candidate)) break;
    kept.push(allIds[i]!);
  }
  const fallback = { ...base, ids: kept, truncated: true, hint: truncatedHint };
  if (fits(fallback)) return fallback;
  const minimal = { ...base, truncated: true };
  if (fits(minimal)) return minimal;
  return fits(base) ? base : null;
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
  const queryHint = `ef_artwork(action="list", group="character", query=${JSON.stringify(result.id)})`;
  if (pairingStatus === "conflict") {
    const conflictProj = capJsonProjection(
      result as unknown as Record<string, unknown>,
      "artwork",
      { pairingStatus, count: 0, queryHint } satisfies CharacterArtworkProjection,
      undefined,
      "",
    );
    return conflictProj ? { ...result, artwork: conflictProj } : result;
  }
  const hits = artwork.findCharacterArtworks(result.id);
  if (hits.length === 0) return result;

  const base: CharacterArtworkProjection = {
    pairingStatus,
    count: hits.length,
    queryHint,
  };
  const proj = capJsonProjection(
    result as unknown as Record<string, unknown>,
    "artwork",
    base,
    pairingStatus === "verified" ? hits.map((h) => h.id) : undefined,
    '更多图片请调用 ef_artwork(action="list", group="character")',
  );
  return proj ? { ...result, artwork: proj } : result;
}

function normalizeSnsAt(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return null;
}

/**
 * Post-pagination display projection for `ef_story` (covers single-scene
 * `kind="chat"` and `kind="scene"` where scene ID is `data.target`, as well as
 * mission/main/invitation pages where each SNS row carries `row.scene` + `row.at` + `row.mediaRefs`).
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
  const defaultScene =
    data.kind === "chat" || data.kind === "scene" ? data.target : null;
  const found: Array<{ ref: string; entries: ArtworkEntry[] }> = [];
  const seenIds = new Set<string>();
  let anyMediaRow = false;

  for (const row of rows) {
    const rawRefs = row.mediaRefs;
    if (!Array.isArray(rawRefs) || rawRefs.length === 0) continue;
    const scene =
      typeof row.scene === "string" && row.scene.trim() ? row.scene.trim() : defaultScene;
    const at = normalizeSnsAt(row.at);
    if (!scene || !at) continue;
    anyMediaRow = true;

    for (let refIndex = 0; refIndex < rawRefs.length; refIndex++) {
      const r = rawRefs[refIndex];
      if (typeof r !== "string" || !r.trim()) continue;
      const trimmed = r.trim();
      const entries = artwork.findSnsArtworks(scene, at, trimmed, refIndex);
      if (entries.length > 0) {
        const fresh = entries.filter((e) => !seenIds.has(e.id));
        if (fresh.length > 0) {
          for (const e of fresh) seenIds.add(e.id);
          found.push({ ref: trimmed, entries: fresh });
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

function nonEmptyString(val: unknown): string | null {
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

/**
 * Strictly match document artwork references by verified `(textKey, rawTag)` /
 * `(richContentId, rawTag)` coordinates. Only falls back to bare `rawTag` when
 * the document/row itself carries no `textKey` or `richContentId`.
 */
function collectDocumentHits(
  result: DocumentResult,
  artwork: ArtworkAccess,
): { hits: ArtworkEntry[]; hasPairedTag: boolean } {
  const hits: ArtworkEntry[] = [];
  const seen = new Set<string>();
  let hasPairedTag = false;

  const addAll = (entries: ArtworkEntry[]): void => {
    for (const e of entries) {
      if (!seen.has(e.id)) {
        seen.add(e.id);
        hits.push(e);
      }
    }
  };

  const matchScoped = (
    textKey: string | null,
    richContentId: string | null,
    tags: Iterable<string>,
  ): void => {
    const tagList = [...new Set(tags)];
    // S8: Always require a paired `<image ...>...</image>` tag before attaching
    // `reading_tag` artwork (never attach solely by textKey/richContentId when
    // only inline `<image=...>` icons or plain text are present).
    if (tagList.length === 0) return;
    hasPairedTag = true;
    if (textKey) {
      for (const tag of tagList) addAll(artwork.findReadingByKeyAndTag(textKey, tag));
      return;
    }
    if (richContentId) {
      for (const tag of tagList) {
        addAll(artwork.findReadingByRichContentAndTag(richContentId, tag));
      }
      return;
    }
    for (const tag of tagList) addAll(artwork.findReadingByRawTag(tag));
  };

  if (result.kind === "lore") {
    const body = typeof result.body === "string" ? result.body : "";
    const textKey = nonEmptyString(result.textKey);
    const richId =
      nonEmptyString(result.richContentId) ??
      nonEmptyString(getLoreContentId(result)) ??
      nonEmptyString(result.contentId);
    matchScoped(textKey, richId, collectPairedImageTags(body));
  } else if (result.kind === "scene") {
    for (const row of result.rows) {
      const tags: string[] = [];
      if (typeof row.text === "string") tags.push(...collectPairedImageTags(row.text));
      if (typeof row.body === "string") tags.push(...collectPairedImageTags(row.body));
      const rowKey = nonEmptyString(row.k);
      const rowRich = nonEmptyString(row.richContentId);
      if (rowKey || rowRich || tags.length > 0) {
        matchScoped(rowKey, rowRich, tags);
      }
    }
  } else if (result.kind === "text") {
    const textKey = nonEmptyString(result.target);
    const tags: string[] = [];
    if (typeof result.body === "string") tags.push(...collectPairedImageTags(result.body));
    const translations = result.translations as Record<string, unknown> | undefined;
    if (translations && typeof translations === "object") {
      for (const val of Object.values(translations)) {
        if (typeof val === "string") tags.push(...collectPairedImageTags(val));
      }
    }
    if (textKey || tags.length > 0) matchScoped(textKey, null, tags);
  }

  return { hits, hasPairedTag };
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
  // For JSON-serialized `scene`/`text` (no markdown), avoid breaking JSON parse.
  if (!result.markdown) return rendered;

  const { hits, hasPairedTag } = collectDocumentHits(result, artwork);
  if (!hasPairedTag && hits.length === 0) return rendered;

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

  const { hits } = collectDocumentHits(result, artwork);
  if (hits.length === 0) return result;

  const base: ArtworkJsonProjection = {
    pairingStatus,
    count: hits.length,
    ...(pairingStatus !== "verified"
      ? { queryHint: 'ef_artwork(action="list", group="reading")' }
      : {}),
  };
  const proj = capJsonProjection(
    result as unknown as Record<string, unknown>,
    "artwork",
    base,
    pairingStatus === "verified" ? hits.map((e) => e.id) : undefined,
    '更多插图请调用 ef_artwork(action="list", group="reading")',
  );
  return proj ? { ...result, artwork: proj } : result;
}
