/**
 * Consumer side of the `efdp-reading/v1` text snapshot contract.
 *
 * The data pipeline owns the contract; this module states what this server
 * understands of it: the supported schema and rule revisions, size limits,
 * the manifest shape, and the two identity derivations (selected-input
 * fingerprint and generation snapshot). Compatibility is decided by schema,
 * rules and capabilities only — never by comparing producer and consumer
 * version numbers.
 */

import { createHash } from "node:crypto";

export const READING_SCHEMA = "efdp-reading/v1";

/** Extraction rule revisions this server can read. */
export const SUPPORTED_RULES: readonly number[] = [2];

export const READING_REGION = "CN";

/** Inclusive size limits, in bytes: 1 MiB, 1 GiB, 4 GiB. */
export const COVERAGE_MAX_BYTES = 2 ** 20;
export const GZIP_MAX_BYTES = 2 ** 30;
export const DATABASE_MAX_BYTES = 2 ** 32;

/** Fixed asset names of a release and the database inside the archive. */
export const READING_FILES = {
  manifest: "endfield.sqlite.manifest.json",
  coverage: "endfield.sqlite.coverage.json",
  gzip: "endfield.sqlite.gz",
  database: "endfield.sqlite",
} as const;

/** Every table of contract §5, all of which must exist in a library. */
export const READING_TABLES = [
  "snapshot",
  "words",
  "origin",
  "missions",
  "links",
  "sns",
  "graph",
  "script",
  "tracks",
  "resources",
  "provenance",
] as const;

/** Tables whose row count the coverage statistics vouch for. */
export const COUNTED_TABLES = [
  "missions",
  "graph",
  "tracks",
  "sns",
  "origin",
  "resources",
  "words",
] as const;
export type CountedTable = (typeof COUNTED_TABLES)[number];

/**
 * Snapshot content this server's capabilities rely on. A library without
 * one of them is readable as text but cannot serve every tool.
 */
export const REQUIRED_RESOURCES: readonly string[] = [
  "levels",
  "tables/CharacterTable.json",
  "RichContentTable.json",
  "prts/PrtsAllItem.json",
  "wiki/WikiEntryDataTable.json",
];

export interface ReadingAsset {
  bytes: number;
  sha256: string;
}

export interface ReadingVersions {
  launcher: string;
  game: string;
  res: string;
  main: string;
  initial: string;
}

export interface ReadingManifest {
  schema: string;
  rules: number;
  region: string;
  versions: ReadingVersions;
  inputs: {
    selected: string;
    indexes: Record<string, string>;
  };
  revision: number;
  snapshot: string;
  producer: { name: string; version: string; commit: string | null };
  database: ReadingAsset;
  gzip: ReadingAsset;
  coverage: ReadingAsset;
}

/** One logical resource the library was built from. */
export interface SelectedInput {
  group: string;
  name: string;
  md5: string;
  length: number;
}

const HEX64 = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Error(`${label}缺失或不是对象`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.length) throw Error(`${label}缺失`);
  return value;
}

function hex(value: unknown, label: string): string {
  if (typeof value !== "string" || !HEX64.test(value)) {
    throw Error(`${label}必须是 64 位小写十六进制摘要`);
  }
  return value;
}

function whole(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw Error(`${label}必须是整数`);
  }
  if (value < min || value > max) throw Error(`${label}超出允许范围`);
  return value;
}

function asset(value: unknown, label: string, max: number): ReadingAsset {
  const a = record(value, label);
  return {
    bytes: whole(a.bytes, `${label}字节数`, 1, max),
    sha256: hex(a.sha256, `${label}摘要`),
  };
}

function versions(value: unknown): ReadingVersions {
  const v = record(value, "versions");
  return {
    launcher: text(v.launcher, "versions.launcher"),
    game: text(v.game, "versions.game"),
    res: text(v.res, "versions.res"),
    main: text(v.main, "versions.main"),
    initial: text(v.initial, "versions.initial"),
  };
}

function indexes(value: unknown): Record<string, string> {
  const map = record(value, "inputs.indexes");
  const entries = Object.entries(map);
  if (entries.length === 0) {
    throw Error("清单缺少 inputs.indexes 记录");
  }
  const out: Record<string, string> = {};
  for (const [group, digest] of entries) {
    out[group] = hex(digest, `inputs.indexes.${group}`);
  }
  return out;
}

/**
 * Validate a parsed manifest and return it typed. Throws a Chinese message
 * naming the first field that violates the contract, before any download.
 */
export function verifyManifest(input: unknown): ReadingManifest {
  const m = record(input, "清单");
  if (m.schema !== READING_SCHEMA) {
    throw Error(
      `不支持的清单 schema：${String(m.schema)}（本版本只支持 ${READING_SCHEMA}）`,
    );
  }
  if (typeof m.rules !== "number" || !SUPPORTED_RULES.includes(m.rules)) {
    throw Error(
      `不支持的提取规则 rules=${String(m.rules)}（本版本支持 ${SUPPORTED_RULES.join("、")}）`,
    );
  }
  if (m.region !== READING_REGION) {
    throw Error(
      `不支持的地区 region=${String(m.region)}（本版本只支持 ${READING_REGION}）`,
    );
  }
  const manifest: ReadingManifest = {
    schema: READING_SCHEMA,
    rules: m.rules,
    region: READING_REGION,
    versions: versions(m.versions),
    inputs: {
      selected: hex(record(m.inputs, "inputs").selected, "inputs.selected"),
      indexes: indexes(record(m.inputs, "inputs").indexes),
    },
    revision: whole(m.revision, "revision", 1, Number.MAX_SAFE_INTEGER),
    snapshot: hex(m.snapshot, "snapshot"),
    producer: producer(m.producer),
    database: asset(m.database, "database", DATABASE_MAX_BYTES),
    gzip: asset(m.gzip, "gzip", GZIP_MAX_BYTES),
    coverage: asset(m.coverage, "coverage", COVERAGE_MAX_BYTES),
  };
  if (deriveSnapshot(manifest) !== manifest.snapshot) {
    throw Error("清单的 snapshot 与 rules、region、inputs.selected 不符");
  }
  return manifest;
}

function producer(value: unknown): ReadingManifest["producer"] {
  const p = record(value, "producer");
  if (!("commit" in p)) {
    throw Error("producer.commit 字段缺失（须为 40 位十六进制提交号或 null）");
  }
  const commit = p.commit === null ? null : text(p.commit, "producer.commit");
  if (commit !== null && !COMMIT.test(commit)) {
    throw Error("producer.commit 必须是 40 位十六进制提交号或 null");
  }
  return {
    name: text(p.name, "producer.name"),
    version: text(p.version, "producer.version"),
    commit,
  };
}

/**
 * Fingerprint of the selected inputs: one sorted line per resource,
 * `<group> <name> <md5> <length>`, each newline-terminated. Reading the same
 * resource twice changes nothing; repacking a resource without changing its
 * content changes nothing either.
 */
export function selectedFingerprint(entries: Iterable<SelectedInput>): string {
  const lines = new Set<string>();
  for (const e of entries) {
    lines.add(`${e.group} ${e.name} ${e.md5.toUpperCase()} ${e.length}\n`);
  }
  return createHash("sha256")
    .update([...lines].sort().join(""), "utf8")
    .digest("hex");
}

/** Whatever carries the three identity fields: a manifest or a provenance row. */
export type SnapshotSource = { rules: number; region: string } & (
  | { selected: string }
  | { inputs: { selected: string } }
);

/**
 * Generation identity: rules and selected inputs only, never time or
 * revision. Accepts a manifest (`inputs.selected`) or a provenance row.
 */
export function deriveSnapshot(source: SnapshotSource): string {
  const selected =
    "selected" in source ? source.selected : source.inputs.selected;
  return createHash("sha256")
    .update(
      JSON.stringify([READING_SCHEMA, source.rules, source.region, selected]),
      "utf8",
    )
    .digest("hex");
}
