/**
 * Coverage statistics (`endfield.sqlite.coverage.json`): the third file of a
 * package. It must agree with the manifest byte for byte and field for field,
 * and later vouches for the row counts inside the library.
 */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  COVERAGE_MAX_BYTES,
  COUNTED_TABLES,
  READING_FILES,
  READING_SCHEMA,
  type CountedTable,
  type ReadingManifest,
} from "./contract.js";

export interface ReadingCoverage {
  snapshot: string;
  rules: number;
  region: string;
  selected: string;
  counts: Record<CountedTable, number>;
  locales: Array<{ lang: string; n: number }>;
  levels: Record<string, number>;
}

/** Read a file that must stay small; a larger one is rejected unread. */
export async function readSmallFile(
  path: string,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const info = await stat(path).catch((err: NodeJS.ErrnoException) => {
    throw Error(`无法读取${label}（${err.code ?? err.message}）`);
  });
  if (!info.isFile() || info.size > maxBytes)
    throw Error(`${label}缺失或超过大小上限`);
  return readFile(path);
}

/** Parse and validate coverage text against the manifest it ships with. */
export function parseCoverage(
  text: string,
  manifest: ReadingManifest,
): ReadingCoverage {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw Error("覆盖统计不是合法的 JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw Error("覆盖统计不是对象");
  }
  const c = raw as Record<string, unknown>;
  if (c.schema !== READING_SCHEMA) throw Error("覆盖统计的 schema 不受支持");
  if (c.snapshot !== manifest.snapshot)
    throw Error("覆盖统计与清单的 snapshot 不一致");
  if (c.rules !== manifest.rules) throw Error("覆盖统计与清单的 rules 不一致");
  if (c.region !== manifest.region)
    throw Error("覆盖统计与清单的 region 不一致");
  if (c.selected !== manifest.inputs.selected) {
    throw Error("覆盖统计与清单的 inputs.selected 不一致");
  }
  return {
    snapshot: manifest.snapshot,
    rules: manifest.rules,
    region: manifest.region,
    selected: manifest.inputs.selected,
    counts: counts(c.counts),
    locales: locales(c.locales),
    levels: levels(c.levels),
  };
}

function levels(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Error("覆盖统计缺少 levels");
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      throw Error(`覆盖统计的 levels.${k} 无效`);
    }
    out[k] = v;
  }
  return out;
}

function counts(value: unknown): Record<CountedTable, number> {
  if (!value || typeof value !== "object") throw Error("覆盖统计缺少 counts");
  const raw = value as Record<string, unknown>;
  const out = {} as Record<CountedTable, number>;
  for (const table of COUNTED_TABLES) {
    const n = raw[table];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
      throw Error(`覆盖统计的 counts.${table} 无效`);
    }
    // Contract §9: a zero count means the whole content class is missing,
    // and the consumer abandons the package instead of installing it.
    if (n === 0) {
      throw Error(`覆盖统计的 counts.${table} 为 0，该类内容整体缺失`);
    }
    out[table] = n;
  }
  return out;
}

function locales(value: unknown): Array<{ lang: string; n: number }> {
  if (!Array.isArray(value) || !value.length)
    throw Error("覆盖统计缺少 locales");
  const seen = new Set<string>();
  return value.map((item) => {
    const lang = (item as { lang?: unknown })?.lang;
    const n = (item as { n?: unknown })?.n;
    if (
      typeof lang !== "string" ||
      !lang ||
      typeof n !== "number" ||
      !Number.isSafeInteger(n)
    ) {
      throw Error("覆盖统计的 locales 记录无效");
    }
    if (n < 1 || seen.has(lang))
      throw Error(`覆盖统计的语言 ${lang} 重复或没有记录`);
    seen.add(lang);
    return { lang, n };
  });
}

/** Load the coverage file of a package directory and tie it to its manifest. */
export async function readCoverage(
  folder: string,
  manifest: ReadingManifest,
): Promise<ReadingCoverage> {
  const path = join(folder, READING_FILES.coverage);
  const bytes = await readSmallFile(path, COVERAGE_MAX_BYTES, "覆盖统计");
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (
    bytes.length !== manifest.coverage.bytes ||
    digest !== manifest.coverage.sha256
  ) {
    throw Error("覆盖统计与清单的长度或摘要不符");
  }
  return parseCoverage(bytes.toString("utf8"), manifest);
}
