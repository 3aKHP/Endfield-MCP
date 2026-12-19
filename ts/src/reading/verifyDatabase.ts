/**
 * Structural verification of an extracted snapshot library (contract §9):
 * identity, provenance, tables, row counts, languages, required resources
 * and representative queries. Runs on the temporary file before it replaces
 * anything, and again on demand through `story verify`.
 */

import { Database } from "bun:sqlite";
import {
  COUNTED_TABLES,
  REQUIRED_RESOURCES,
  READING_TABLES,
  deriveSnapshot,
  type ReadingManifest,
} from "./contract.js";
import type { ReadingCoverage } from "./coverage.js";

/** Fields of the single `provenance` row. */
interface Provenance {
  selected: string;
  rules: number;
  region: string;
  indexes: string;
}

/** Indexes of the contract DDL (§5); without one, its queries become scans. */
export const READING_INDEXES = [
  "bykey",
  "byscene",
  "bymission",
  "reverseLinks",
  "scene",
] as const;

/**
 * The refusal for a quick_check report that is not a single "ok". The first
 * lines carry the damage; a long report (real damage lists every never-used
 * page, and a driver may deliver the whole report as one multi-line row) is
 * capped with the total, so the reason stays one short line.
 */
export function quickCheckFailure(report: string[]): Error {
  const lines = report.flatMap((row) => row.split("\n"));
  const head = lines.slice(0, 5).join("；");
  const more = lines.length > 5 ? `；共 ${lines.length} 行` : "";
  return Error(`数据库完整性检查（quick_check）未通过（${head}${more}）`);
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw Error(`${label}不是合法的 JSON`);
  }
}

function sameIndexEntry(a: unknown, b: unknown): boolean {
  const left =
    a && typeof a === "object" ? (a as Record<string, unknown>) : null;
  const right =
    b && typeof b === "object" ? (b as Record<string, unknown>) : null;
  if (!left || !right) return false;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((k) => left[k] === right[k]);
}

/**
 * Run `pragma quick_check` and return its report. A damaged library can make
 * the pragma itself throw; the throw is kept as the reason.
 */
export function runQuickCheck(db: Database): string[] {
  try {
    return db
      .query<{ quick_check: string }, []>("pragma quick_check")
      .all()
      .map((row) => row.quick_check);
  } catch (err) {
    throw Error(
      `数据库完整性检查（quick_check）未通过（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
}

function checkIdentity(db: Database, manifest: ReadingManifest): void {
  const version = db
    .query<{ user_version: number }, []>("pragma user_version")
    .get();
  if (version?.user_version !== 1) throw Error("数据库的 user_version 不是 1");
  const report = runQuickCheck(db);
  // The pragma reports page damage across several rows instead of only
  // "ok"; the reason keeps the leading rows of the diagnosis.
  if (report.length !== 1 || report[0] !== "ok") throw quickCheckFailure(report);

  const ids = db.query<{ id: string }, []>("select id from snapshot").all();
  if (ids.length !== 1 || ids[0]?.id !== manifest.snapshot) {
    throw Error("数据库内的代际标识与清单不一致");
  }
  const rows = db
    .query<
      Provenance,
      []
    >("select selected,rules,region,indexes from provenance")
    .all();
  const p = rows[0];
  if (rows.length !== 1 || !p) throw Error("数据库缺少来源记录（provenance）");
  if (p.selected !== manifest.inputs.selected)
    throw Error("数据库来源指纹与清单不一致");
  if (p.rules !== manifest.rules || p.region !== manifest.region) {
    throw Error("数据库的规则修订或地区与清单不一致");
  }
  if (deriveSnapshot(p) !== manifest.snapshot)
    throw Error("数据库的代际标识与来源不符");
  if (
    !sameIndexEntry(
      parseJson(p.indexes, "provenance.indexes"),
      manifest.inputs.indexes,
    )
  ) {
    throw Error("数据库记录的目录摘要与清单不一致");
  }
}

function checkTables(db: Database, coverage: ReadingCoverage): void {
  const rows = db
    .query<
      { name: string },
      []
    >("select name from sqlite_master where type='table'")
    .all();
  const present = new Set(rows.map((r) => r.name));
  for (const table of READING_TABLES) {
    if (!present.has(table)) throw Error(`缺少数据表 ${table}`);
  }
  const indexNames = new Set(
    db
      .query<{ name: string }, []>(
        "select name from sqlite_master where type='index'",
      )
      .all()
      .map((r) => r.name),
  );
  for (const index of READING_INDEXES) {
    if (!indexNames.has(index)) throw Error(`缺少索引 ${index}`);
  }
  for (const table of COUNTED_TABLES) {
    // Contract §9: an empty counted table means the whole content class is
    // missing, even when coverage and the library agree about it.
    if (coverage.counts[table] === 0) {
      throw Error(`数据表 ${table} 为空，该类内容整体缺失`);
    }
    const row = db
      .query<{ n: number }, []>(`select count(*) n from ${table}`)
      .get();
    if (row?.n !== coverage.counts[table]) {
      throw Error(`数据表 ${table} 的行数与覆盖统计不一致`);
    }
  }
}

function checkLanguages(db: Database, coverage: ReadingCoverage): void {
  for (const { lang, n } of coverage.locales) {
    const row = db
      .query<
        { n: number },
        [string]
      >("select count(*) n from words where lang=?")
      .get(lang);
    if (row?.n !== n) throw Error(`语言 ${lang} 的正文记录与覆盖统计不一致`);
  }
  const row = db
    .query<{ n: number }, []>("select count(distinct lang) n from words")
    .get();
  if (row?.n !== coverage.locales.length)
    throw Error("库内语言与覆盖统计不一致");
}

/** A few reads that every capability depends on; malformed content fails here. */
function sampleQueries(db: Database, coverage: ReadingCoverage): void {
  const lang = coverage.locales[0]?.lang;
  if (!lang) throw Error("覆盖统计没有语言");
  const first = <T>(sql: string, ...params: string[]): T | null | undefined =>
    db.query<T, string[]>(sql).get(...params);
  if (
    coverage.counts.words > 0 &&
    !first("select body from words where lang=? limit 1", lang)
  ) {
    throw Error("抽样查询失败：读不出正文");
  }
  if (coverage.counts.origin > 0) {
    const row = first<{ src: string }>(
      "select o.src from origin o join words w on w.k=o.k where w.lang=? limit 1",
      lang,
    );
    if (!row?.src) throw Error("抽样查询失败：读不出正文来源");
  }
  if (coverage.counts.missions > 0) {
    const m = first<{ data: string }>("select data from missions limit 1");
    const parsed = parseJson(m?.data ?? "", "任务定义") as {
      steps?: unknown;
      path?: unknown;
    } | null;
    if (!Array.isArray(parsed?.steps) || !Array.isArray(parsed?.path)) {
      throw Error("抽样查询失败：任务定义缺少步骤");
    }
  }
  if (coverage.counts.sns > 0) {
    const s = first<{ data: string }>("select data from sns limit 1");
    const parsed = parseJson(s?.data ?? "", "通讯对话") as {
      nodes?: unknown;
    } | null;
    if (!parsed?.nodes || typeof parsed.nodes !== "object") {
      throw Error("抽样查询失败：通讯对话缺少节点");
    }
  }
  if (coverage.counts.graph > 0) {
    const g = first<{ data: string }>("select data from graph limit 1");
    const parsed = parseJson(g?.data ?? "", "对话图") as {
      nodes?: unknown;
      edges?: unknown;
    } | null;
    if (!Array.isArray(parsed?.nodes) || !Array.isArray(parsed?.edges)) {
      throw Error("抽样查询失败：对话图缺少节点或连线");
    }
  }
  for (const path of REQUIRED_RESOURCES) {
    const r = first<{ data: string }>(
      "select data from resources where path=?",
      path,
    );
    if (!r) throw Error(`缺少资料 ${path}`);
    parseJson(r.data, `资料 ${path}`);
  }
}

/** Verify an extracted library file. Throws a Chinese message on the first failure. */
export function verifyDatabase(
  path: string,
  manifest: ReadingManifest,
  coverage: ReadingCoverage,
): void {
  let db: Database;
  try {
    db = new Database(path, { readonly: true });
  } catch (err) {
    throw Error(
      `数据库无法以只读方式打开（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
  try {
    checkIdentity(db, manifest);
    checkTables(db, coverage);
    checkLanguages(db, coverage);
    sampleQueries(db, coverage);
  } finally {
    db.close();
  }
}
