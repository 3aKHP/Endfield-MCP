/**
 * Consumer acceptance gate for a text snapshot package.
 *
 * Installs a three-file package through the official installer into a
 * temporary store, starts the server against it and walks the whole reading
 * surface: every mission to its last page, the two reading questions with
 * their cross-checks, and representative queries of every domain. Counts,
 * identifiers and digests go into a summary that is compared with a
 * committed baseline: only an empty category, a broken link or order, or a
 * failed key sample is fatal — growth and small count changes are reported.
 *
 * Usage (from the package directory):
 *   bun run accept:reading -- <package-directory> [options]
 *
 * Options:
 *   --baseline <path>   baseline to compare (default tests/reading/baseline.json);
 *                       the default invocation always compares, and a missing,
 *                       unreadable or malformed baseline fails the gate
 *   --strict-baseline   require a 64-hex package.snapshot, complete keySets,
 *                       and per-language words integrity counts in the baseline
 *   --approval <path>   reviewed efdp-reading-approval/1 JSON waiving exact,
 *                       non-wildcard reviewable changes for one generation pair
 *   --write-baseline    write the baseline from this run instead of comparing;
 *                       a deliberate act, and refused when a check failed
 *   --no-baseline       skip the comparison on request; the only way to run
 *                       without a baseline
 *   --fixture           gate the synthetic package built from the shared
 *                       fixture instead of a real snapshot (baseline default
 *                       tests/reading/baseline-fixture.json)
 *
 * The single JSON summary goes to stdout; progress goes to stderr. Needs no
 * network. `EF_BIN` names the executable under test; the default runs the
 * source entry point, so a build is not required. Exit codes: 0 pass, 1
 * failed checks or comparison, 2 usage error.
 */

import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { removeScratch } from "../src/reading/fsRetry.js";
import { GenerationStore, localPackage } from "../src/reading/store.js";
import { READING_FILES } from "../src/reading/contract.js";
import { buildPackage } from "../tests/reading/helpers.js";
import { synthetic } from "../tests/reading/synthetic.js";

const pkgDir = join(import.meta.dir, "..");
const TOOL_NAMES = [
  "ef_artwork",
  "ef_catalog",
  "ef_character",
  "ef_document",
  "ef_search",
  "ef_story",
  "ef_timeline",
  "ef_wiki_page",
  "ef_wiki_search",
];

/** The two reading questions of this release, on a real snapshot. */
const MAIN_TARGET = "1.1";
const INVITATION_TARGET = "提弗洛斯";
/** The synthetic character, on the fixture. */
const FIXTURE_CHARACTER = "合成干员";

// --- baseline ---------------------------------------------------------------

export interface Asset {
  bytes: number;
  sha256: string;
}

export interface Baseline {
  package: {
    snapshot: string;
    rules: number;
    res: string;
    revision: number;
    gzip: Asset;
    database: Asset;
    coverage: Asset;
  };
  tools: string[];
  catalog: Record<string, { total: number; sample: string[] }>;
  missions: { traversed: number; rows: number; pages: number };
  questions: {
    main: {
      target: string;
      kind: string;
      scope: string;
      missions: string[];
      rows: number;
      steps: number;
      pages: number;
    };
    mainGuide: { rows: number; steps: number; pages: number };
    invitation: {
      target: string;
      kind: string;
      scope: string;
      rows: number;
      steps: number;
      pages: number;
      chats: string[];
    };
  };
  search: { literal: number; speaker: number; voice: number; regex: number };
  timeline: {
    main: { rows: number; scenes: number };
    invitation: { rows: number };
  };
  character: {
    voices: number;
    archives: number;
    stories: number;
    invitations: number;
  };
  document: {
    scene: number;
    translations: number;
    lore: { category: string; group: string; item: string } | null;
    wiki: { category: string; group: string; item: string } | null;
  };
  /** Optional stable ID sets for detecting hidden losses even when totals grow. */
  keySets?: {
    mainScenes?: string[];
    mainSources?: string[];
    branches?: Record<string, string[]>;
  };
  /** Per-language text completeness counts read directly from the verified DB (no text bodies). */
  words?: Record<string, { total: number; nonEmpty: number; blank: number }>;
}

export interface Approval {
  schema: "efdp-reading-approval/1";
  reason: string;
  baselineSnapshot: string;
  baselineDatabaseSha256: string;
  candidateSnapshot: string;
  candidateDatabaseSha256: string;
  /** Exact reviewable finding messages approved for this generation pair. */
  approvedChanges: string[];
}

export interface Comparison {
  failures: string[];
  /** Hard structural failures that an approval record cannot waive. */
  hardFailures: string[];
  /** Reviewable regressions or losses that require a matching approval. */
  reviewFailures: string[];
  notes: string[];
}

const grew = (label: string, base: number, now: number): string =>
  `${label} ${base} → ${now} (${now > base ? "grew" : "changed"})`;

const dropped = (label: string, base: number, now: number): string =>
  `${label} dropped: ${base} → ${now}`;

const HEX64 = /^[0-9a-f]{64}$/;

const isHex64 = (value: unknown): value is string =>
  typeof value === "string" && HEX64.test(value);

const isNonNegInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Validate and load a reviewed revision approval record from a single file read.
 * Wildcards or empty reason/approvedChanges are rejected outright.
 */
export function loadApproval(
  path: string,
): { ok: true; approval: Approval; sha256: string } | { ok: false; reason: string } {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    return {
      ok: false,
      reason: `approval ${path} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    return {
      ok: false,
      reason: `approval ${path} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const a = parsed as Partial<Approval>;
  if (
    !a ||
    typeof a !== "object" ||
    Array.isArray(a) ||
    a.schema !== "efdp-reading-approval/1" ||
    typeof a.reason !== "string" ||
    !a.reason.trim() ||
    !isHex64(a.baselineSnapshot) ||
    !isHex64(a.baselineDatabaseSha256) ||
    !isHex64(a.candidateSnapshot) ||
    !isHex64(a.candidateDatabaseSha256) ||
    !Array.isArray(a.approvedChanges) ||
    a.approvedChanges.length === 0 ||
    a.approvedChanges.some((c) => typeof c !== "string" || !c.trim() || c.includes("*"))
  ) {
    return {
      ok: false,
      reason: `approval ${path} is malformed (requires efdp-reading-approval/1, reason, 64-hex identities, and explicit non-wildcard approvedChanges)`,
    };
  }
  return { ok: true, approval: a as Approval, sha256 };
}

const BLANK_CHARS = " \t\r\n\v\f\u00a0\u3000";

const BRANCH_KEY_RE = /^[^#]+(?:#.+|::entry)$/;

function hasCompleteKeySets(base: Baseline): boolean {
  const k = base.keySets;
  if (!k || typeof k !== "object" || Array.isArray(k)) return false;
  if (
    !Array.isArray(k.mainScenes) ||
    k.mainScenes.length === 0 ||
    !k.mainScenes.every((v) => typeof v === "string" && v.length > 0)
  )
    return false;
  if (
    !Array.isArray(k.mainSources) ||
    k.mainSources.length === 0 ||
    !k.mainSources.every((v) => typeof v === "string" && v.length > 0)
  )
    return false;
  if (!k.branches || typeof k.branches !== "object" || Array.isArray(k.branches))
    return false;
  const branchEntries = Object.entries(k.branches);
  if (branchEntries.length === 0) return false;
  return branchEntries.every(
    ([id, arr]) =>
      BRANCH_KEY_RE.test(id) &&
      Array.isArray(arr) &&
      arr.length >= 2 &&
      arr.every((v) => typeof v === "string" && v.length > 0),
  );
}

function hasCompleteWords(base: Baseline): boolean {
  const w = base.words;
  if (!w || typeof w !== "object" || Array.isArray(w)) return false;
  const entries = Object.entries(w);
  if (entries.length === 0) return false;
  return entries.every(
    ([lang, v]) =>
      lang.length > 0 &&
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      isNonNegInt(v.total) &&
      isNonNegInt(v.nonEmpty) &&
      isNonNegInt(v.blank) &&
      v.nonEmpty + v.blank === v.total,
  );
}

/**
 * Validate the full baseline schema required by `--strict-baseline`.
 * Returns a list of missing or malformed requirements (empty when valid).
 */
const REQUIRED_CATALOG_SCOPES = [
  "mission",
  "character",
  "chat",
  "main",
  "invitation",
] as const;

export function validateStrictBaseline(base: Baseline): string[] {
  const missing: string[] = [];
  if (!isHex64(base.package?.snapshot)) missing.push("valid 64-hex package.snapshot");
  if (!isHex64(base.package?.database?.sha256))
    missing.push("valid 64-hex package.database.sha256");
  if (!isNonNegInt(base.package?.database?.bytes))
    missing.push("non-negative integer package.database.bytes");
  if (!isHex64(base.package?.gzip?.sha256))
    missing.push("valid 64-hex package.gzip.sha256");
  if (!isNonNegInt(base.package?.gzip?.bytes))
    missing.push("non-negative integer package.gzip.bytes");
  if (!isHex64(base.package?.coverage?.sha256))
    missing.push("valid 64-hex package.coverage.sha256");
  if (!isNonNegInt(base.package?.coverage?.bytes))
    missing.push("non-negative integer package.coverage.bytes");
  if (
    !Array.isArray(base.tools) ||
    base.tools.length === 0 ||
    !base.tools.every((t) => typeof t === "string" && t.length > 0)
  )
    missing.push("non-empty tools list");

  const catalogEntries =
    base.catalog && typeof base.catalog === "object" && !Array.isArray(base.catalog)
      ? Object.entries(base.catalog)
      : [];
  if (
    catalogEntries.length === 0 ||
    !catalogEntries.every(
      ([k, v]) =>
        k.length > 0 &&
        v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        isNonNegInt(v.total) &&
        Array.isArray(v.sample) &&
        v.sample.every((s) => typeof s === "string"),
    )
  ) {
    missing.push("valid catalog counts");
  } else {
    for (const scope of REQUIRED_CATALOG_SCOPES) {
      if (!(scope in base.catalog)) {
        missing.push(`required catalog scope ${scope}`);
      }
    }
  }

  const numericChecks: Array<[string, unknown]> = [
    ["missions.traversed", base.missions?.traversed],
    ["missions.rows", base.missions?.rows],
    ["missions.pages", base.missions?.pages],
    ["questions.main.rows", base.questions?.main?.rows],
    ["questions.main.steps", base.questions?.main?.steps],
    ["questions.main.pages", base.questions?.main?.pages],
    ["questions.mainGuide.rows", base.questions?.mainGuide?.rows],
    ["questions.mainGuide.steps", base.questions?.mainGuide?.steps],
    ["questions.mainGuide.pages", base.questions?.mainGuide?.pages],
    ["questions.invitation.rows", base.questions?.invitation?.rows],
    ["questions.invitation.steps", base.questions?.invitation?.steps],
    ["questions.invitation.pages", base.questions?.invitation?.pages],
    ["search.literal", base.search?.literal],
    ["search.speaker", base.search?.speaker],
    ["search.voice", base.search?.voice],
    ["search.regex", base.search?.regex],
    ["timeline.main.rows", base.timeline?.main?.rows],
    ["timeline.main.scenes", base.timeline?.main?.scenes],
    ["timeline.invitation.rows", base.timeline?.invitation?.rows],
    ["character.voices", base.character?.voices],
    ["character.archives", base.character?.archives],
    ["character.stories", base.character?.stories],
    ["character.invitations", base.character?.invitations],
    ["document.scene", base.document?.scene],
    ["document.translations", base.document?.translations],
  ];
  for (const [label, value] of numericChecks) {
    if (!isNonNegInt(value)) missing.push(`non-negative integer ${label}`);
  }
  if (
    typeof base.questions?.main?.scope !== "string" ||
    !base.questions.main.scope ||
    !Array.isArray(base.questions.main.missions) ||
    base.questions.main.missions.length === 0 ||
    !base.questions.main.missions.every((m) => typeof m === "string" && m.length > 0)
  )
    missing.push("valid questions.main scope and missions");
  if (
    typeof base.questions?.invitation?.scope !== "string" ||
    !base.questions.invitation.scope ||
    !Array.isArray(base.questions.invitation.chats) ||
    !base.questions.invitation.chats.every((c) => typeof c === "string")
  )
    missing.push("valid questions.invitation scope and chats");

  if (!hasCompleteKeySets(base))
    missing.push("non-empty keySets (mainScenes, mainSources, branches)");
  if (!hasCompleteWords(base))
    missing.push("complete per-language words integrity counts");
  return missing;
}

const GRAPH_AUXILIARY_KINDS = new Set([
  "DialogTreeExActorNode",
  "DialogTreeExSummaryNode",
  "DialogTreeExCameraNode",
  "DialogTreeExLightNode",
]);

/**
 * Enumerate every reachable multi-option decision point across every `graph`
 * and `sns` scene in the verified installed database. Keys use stable
 * `<sceneId>#<decisionId>` identifiers (`#entry` for multi-entry dialogue
 * graphs, `#<nodeId>` for dialogue/chat decision nodes) so branch losses
 * anywhere in the snapshot — including nested decisions and scenes outside
 * the main/invitation questions — are caught deterministically.
 */
export interface DatabaseBranchAudit {
  branches: Record<string, string[]>;
  integrityErrors: string[];
}

/**
 * Enumerate every reachable multi-option decision point across every `graph`
 * and `sns` scene in the verified installed database, while rejecting dangling
 * graph edges or SNS choice/next destinations. Keys use `<sceneId>::entry` for
 * multi-entry dialogue graphs and `<sceneId>#<nodeId>` for node decisions so
 * entry decisions never collide with a node literally named `entry`.
 */
export function inspectDatabaseBranches(dbPath: string): DatabaseBranchAudit {
  const db = new Database(dbPath, { readonly: true });
  const raw: Record<string, string[]> = {};
  const integrityErrors: string[] = [];
  try {
    for (const row of db
      .query<{ id: string; data: string }, []>("select id, data from graph order by id")
      .all()) {
      const g = JSON.parse(row.data) as {
        nodes?: Array<{ id: string; kind?: string }>;
        edges?: Array<[string, string]>;
      };
      if (!Array.isArray(g.nodes) || !Array.isArray(g.edges)) continue;
      const nodes = new Map(g.nodes.map((n) => [n.id, n]));
      const incoming = new Set<string>();
      const outgoing = new Map<string, Set<string>>();
      for (const [from, to] of g.edges) {
        if (!nodes.has(from) || !nodes.has(to)) {
          integrityErrors.push(`graph ${row.id} has dangling edge ${from}→${to}`);
          continue;
        }
        incoming.add(to);
        if (!outgoing.has(from)) outgoing.set(from, new Set());
        outgoing.get(from)!.add(to);
      }
      const isSide = (id: string): boolean =>
        GRAPH_AUXILIARY_KINDS.has(nodes.get(id)?.kind ?? "") && !outgoing.has(id);
      const entries = g.nodes
        .filter((n) => !incoming.has(n.id) && outgoing.has(n.id))
        .map((n) => n.id);
      if (entries.length >= 2) {
        raw[`${row.id}::entry`] = [...entries].sort();
      }
      const seen = new Set<string>(entries);
      const queue = [...entries];
      while (queue.length > 0) {
        const u = queue.shift()!;
        const nexts = [...(outgoing.get(u) ?? [])].filter((v) => !isSide(v)).sort();
        if (nexts.length >= 2) {
          raw[`${row.id}#${u}`] = nexts;
        }
        for (const v of nexts) {
          if (!seen.has(v)) {
            seen.add(v);
            queue.push(v);
          }
        }
      }
    }

    for (const row of db
      .query<{ id: string; data: string }, []>("select id, data from sns order by id")
      .all()) {
      const chat = JSON.parse(row.data) as {
        start?: string | number;
        nodes?: Record<
          string,
          {
            end?: boolean;
            next?: string | number;
            choices?: Array<{ id?: string | number; to?: string | number }>;
          }
        >;
      };
      if (chat.start === undefined || !chat.nodes) {
        integrityErrors.push(`sns ${row.id} missing start or nodes`);
        continue;
      }
      const startKey = String(chat.start);
      if (!(startKey in chat.nodes)) {
        integrityErrors.push(`sns ${row.id} start node ${startKey} does not exist`);
        continue;
      }
      const seen = new Set<string>();
      const queue: Array<string | number> = [chat.start];
      while (queue.length > 0) {
        const at = queue.shift()!;
        const key = String(at);
        if (seen.has(key)) continue;
        seen.add(key);
        const node = chat.nodes[key];
        if (!node) {
          integrityErrors.push(`sns ${row.id} reached missing node ${key}`);
          continue;
        }
        if (node.end) continue;
        if (Array.isArray(node.choices) && node.choices.length > 0) {
          if (node.choices.length >= 2) {
            raw[`${row.id}#${key}`] = node.choices.map((c) => String(c.id ?? ""));
          }
          for (const ch of node.choices) {
            const target = ch.to === undefined || ch.to === null ? "" : String(ch.to);
            if (!target || !(target in chat.nodes)) {
              integrityErrors.push(
                `sns ${row.id}#${key} choice ${String(ch.id ?? "")} points to missing node ${target || "<empty>"}`,
              );
            } else {
              queue.push(ch.to!);
            }
          }
        } else {
          const nextKey = node.next === undefined || node.next === null ? "" : String(node.next);
          if (!nextKey || !(nextKey in chat.nodes)) {
            integrityErrors.push(
              `sns ${row.id}#${key} points to missing next node ${nextKey || "<empty>"}`,
            );
          } else {
            queue.push(node.next!);
          }
        }
      }
    }
  } finally {
    db.close();
  }
  return {
    branches: Object.fromEntries(
      Object.entries(raw).sort(([a], [b]) => a.localeCompare(b)),
    ),
    integrityErrors,
  };
}

export function readDatabaseBranches(dbPath: string): Record<string, string[]> {
  return inspectDatabaseBranches(dbPath).branches;
}

function readWordStats(
  dbPath: string,
): Record<string, { total: number; nonEmpty: number; blank: number }> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db
      .query(
        "select lang, " +
          "count(*) as total, " +
          "sum(case when trim(coalesce(body, ''), ?) <> '' then 1 else 0 end) as nonEmpty, " +
          "sum(case when trim(coalesce(body, ''), ?) = '' then 1 else 0 end) as blank " +
          "from words group by lang order by lang",
      )
      .all(BLANK_CHARS, BLANK_CHARS) as Array<{
      lang: string;
      total: number;
      nonEmpty: number;
      blank: number;
    }>;
    const out: Record<string, { total: number; nonEmpty: number; blank: number }> = {};
    for (const r of rows) {
      out[r.lang] = {
        total: Number(r.total ?? 0),
        nonEmpty: Number(r.nonEmpty ?? 0),
        blank: Number(r.blank ?? 0),
      };
    }
    return out;
  } finally {
    db.close();
  }
}

/** Check whether relative order of surviving baseline items changed. */
function orderChanged(baseList: string[], nowList: string[]): string[] {
  const pos = new Map(nowList.map((id, i) => [id, i]));
  const surviving = baseList.filter((id) => pos.has(id));
  const swapped: string[] = [];
  for (let i = 1; i < surviving.length; i++) {
    const prev = surviving[i - 1]!;
    const cur = surviving[i]!;
    if (pos.get(cur)! < pos.get(prev)!) {
      swapped.push(`${prev}↔${cur}`);
    }
  }
  return swapped;
}

/**
 * Compare an observed summary with the previous approved baseline.
 *
 * - Hard failures (missing domain/scope, tool change, broken layering, empty
 *   timeline/invitations) can never be waived.
 * - Reviewable regressions (any count drop, removed ID/source/branch, or
 *   reordered key scenes) fail non-zero unless waived verbatim by a valid
 *   approval record bound to both generation snapshots and the candidate DB digest.
 * - Pure growth, pure paging adjustments, and gzip-only changes are notes.
 */
export function compareBaseline(
  base: Baseline,
  now: Baseline,
  approval: Approval | null = null,
): Comparison {
  const hardFailures: string[] = [];
  const reviewFailures: string[] = [];
  const notes: string[] = [];
  const differ = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) !== JSON.stringify(b);

  if (differ(base.tools, now.tools)) hardFailures.push("the tool list changed");

  for (const [scope, entry] of Object.entries(base.catalog)) {
    const seen = now.catalog[scope];
    if (!seen) hardFailures.push(`catalog scope ${scope} disappeared`);
    else if (entry.total > 0 && seen.total === 0)
      hardFailures.push(`catalog scope ${scope} is empty`);
    else if (seen.total < entry.total)
      reviewFailures.push(dropped(`catalog ${scope}`, entry.total, seen.total));
    else if (seen.total > entry.total)
      notes.push(grew(`catalog ${scope}`, entry.total, seen.total));
    if (seen && differ(entry.sample, seen.sample))
      notes.push(`catalog ${scope} sample changed`);
  }
  for (const scope of Object.keys(now.catalog))
    if (!base.catalog[scope]) notes.push(`catalog scope ${scope} is new`);

  if (base.package.snapshot !== now.package.snapshot)
    notes.push(
      `package changed: snapshot ${base.package.snapshot.slice(0, 12)} → ${now.package.snapshot.slice(0, 12)}`,
    );
  for (const file of ["gzip", "database", "coverage"] as const)
    if (differ(base.package[file], now.package[file]))
      notes.push(`${file} digest differs from the baseline package`);

  const q = base.questions.main;
  const n = now.questions.main;
  if (q.scope !== n.scope)
    hardFailures.push(`main scope moved: ${q.scope} → ${n.scope}`);
  const nowMissionSet = new Set(n.missions);
  const removedMissions = q.missions.filter((m) => !nowMissionSet.has(m));
  if (removedMissions.length) {
    reviewFailures.push(
      `main scope missions removed (${removedMissions.length}): ${removedMissions.join(",")}`,
    );
  }
  const swappedMissions = orderChanged(q.missions, n.missions);
  if (swappedMissions.length) {
    reviewFailures.push(
      `main scope mission order changed: ${swappedMissions.join(",")}`,
    );
  } else if (!removedMissions.length && differ(q.missions, n.missions)) {
    notes.push(
      `main scope missions grew: ${q.missions.length} → ${n.missions.length}`,
    );
  }
  if (base.questions.invitation.scope !== now.questions.invitation.scope)
    hardFailures.push(
      `invitation scope moved: ${base.questions.invitation.scope} → ${now.questions.invitation.scope}`,
    );
  if (q.target !== n.target)
    notes.push(`main question target ${q.target} → ${n.target}`);

  // Counts whose decrease signals content/accessibility loss (reviewable).
  const strictCounts: Array<[string, number, number]> = [
    ["missions traversed", base.missions.traversed, now.missions.traversed],
    ["mission rows", base.missions.rows, now.missions.rows],
    ["main rows", q.rows, n.rows],
    ["main steps", q.steps, n.steps],
    [
      "guide+appendix rows",
      base.questions.mainGuide.rows,
      now.questions.mainGuide.rows,
    ],
    [
      "guide+appendix steps",
      base.questions.mainGuide.steps,
      now.questions.mainGuide.steps,
    ],
    [
      "invitation rows",
      base.questions.invitation.rows,
      now.questions.invitation.rows,
    ],
    [
      "invitation steps",
      base.questions.invitation.steps,
      now.questions.invitation.steps,
    ],
    ["search literal", base.search.literal, now.search.literal],
    ["search speaker", base.search.speaker, now.search.speaker],
    ["search voice", base.search.voice, now.search.voice],
    ["search regex", base.search.regex, now.search.regex],
    ["timeline main rows", base.timeline.main.rows, now.timeline.main.rows],
    [
      "timeline main scenes",
      base.timeline.main.scenes,
      now.timeline.main.scenes,
    ],
    [
      "timeline invitation rows",
      base.timeline.invitation.rows,
      now.timeline.invitation.rows,
    ],
    ["character voices", base.character.voices, now.character.voices],
    ["character archives", base.character.archives, now.character.archives],
    ["character stories", base.character.stories, now.character.stories],
    [
      "character invitations",
      base.character.invitations,
      now.character.invitations,
    ],
    ["scene records", base.document.scene, now.document.scene],
    ["translations", base.document.translations, now.document.translations],
  ];
  for (const [label, a, b] of strictCounts) {
    if (!isNonNegInt(a) || !isNonNegInt(b)) {
      hardFailures.push(`metric ${label} is missing or invalid`);
    } else if (b < a) reviewFailures.push(dropped(label, a, b));
    else if (b > a) notes.push(grew(label, a, b));
  }

  // Pure paging count shifts are reported as notes, never false-positive drops.
  const pagingCounts: Array<[string, number, number]> = [
    ["mission pages", base.missions.pages, now.missions.pages],
    ["main pages", q.pages, n.pages],
    [
      "guide+appendix pages",
      base.questions.mainGuide.pages,
      now.questions.mainGuide.pages,
    ],
    [
      "invitation pages",
      base.questions.invitation.pages,
      now.questions.invitation.pages,
    ],
  ];
  for (const [label, a, b] of pagingCounts)
    if (a !== b) notes.push(grew(label, a, b));

  // Removed invitation chats fail even if total counts grew.
  const nowChatSet = new Set(now.questions.invitation.chats);
  const removedChats = base.questions.invitation.chats.filter(
    (id) => !nowChatSet.has(id),
  );
  if (removedChats.length) {
    reviewFailures.push(
      `invitation chat threads removed: ${removedChats.join(",")}`,
    );
  } else if (differ(base.questions.invitation.chats, now.questions.invitation.chats)) {
    notes.push("the invitation chat threads changed (new threads added)");
  }

  // Optional key-set integrity checks catch silent losses even when totals grow.
  if (base.keySets && !now.keySets) {
    reviewFailures.push("candidate summary is missing keySets required by baseline");
  } else if (base.keySets && now.keySets) {
    if (base.keySets.mainSources && !now.keySets.mainSources) {
      reviewFailures.push("candidate summary is missing keySets.mainSources required by baseline");
    } else if (base.keySets.mainSources && now.keySets.mainSources) {
      const present = new Set(now.keySets.mainSources);
      const lost = base.keySets.mainSources.filter((id) => !present.has(id));
      if (lost.length) {
        const preview = lost.slice(0, 10).join(",");
        reviewFailures.push(
          `main sources removed (${lost.length}): ${preview}${lost.length > 10 ? ",..." : ""}`,
        );
      }
    }
    if (base.keySets.mainScenes && !now.keySets.mainScenes) {
      reviewFailures.push("candidate summary is missing keySets.mainScenes required by baseline");
    } else if (base.keySets.mainScenes && now.keySets.mainScenes) {
      const present = new Set(now.keySets.mainScenes);
      const lost = base.keySets.mainScenes.filter((id) => !present.has(id));
      if (lost.length) {
        reviewFailures.push(
          `main scenes removed (${lost.length}): ${lost.slice(0, 10).join(",")}`,
        );
      }
      const swapped = orderChanged(base.keySets.mainScenes, now.keySets.mainScenes);
      if (swapped.length) {
        reviewFailures.push(
          `main scene order changed: ${swapped.slice(0, 10).join(",")}`,
        );
      }
    }
    if (base.keySets.branches && !now.keySets.branches) {
      reviewFailures.push("candidate summary is missing keySets.branches required by baseline");
    } else if (base.keySets.branches && now.keySets.branches) {
      const lostBranches: string[] = [];
      for (const [sceneId, baseChoices] of Object.entries(base.keySets.branches)) {
        const nowChoices = new Set(now.keySets.branches[sceneId] ?? []);
        for (const ch of baseChoices) {
          if (!nowChoices.has(ch)) lostBranches.push(`${sceneId}:${ch}`);
        }
      }
      if (lostBranches.length) {
        reviewFailures.push(
          `branch choices removed (${lostBranches.length}): ${lostBranches.slice(0, 10).join(",")}`,
        );
      }
    }
  }

  // Per-language text completeness checks catch blanked/emptied lines even
  // when keys, row counts, and other languages stay unchanged.
  if (base.words && !now.words) {
    reviewFailures.push("candidate summary is missing words integrity counts required by baseline");
  } else if (base.words && now.words) {
    for (const [lang, b] of Object.entries(base.words)) {
      const c = now.words[lang];
      if (!c) {
        hardFailures.push(`words language ${lang} disappeared`);
      } else {
        if (c.total < b.total) {
          reviewFailures.push(dropped(`words ${lang} total`, b.total, c.total));
        } else if (c.total > b.total) {
          notes.push(grew(`words ${lang} total`, b.total, c.total));
        }
        if (c.nonEmpty < b.nonEmpty) {
          reviewFailures.push(dropped(`words ${lang} non-empty`, b.nonEmpty, c.nonEmpty));
        } else if (c.nonEmpty > b.nonEmpty) {
          notes.push(grew(`words ${lang} non-empty`, b.nonEmpty, c.nonEmpty));
        }
        if (c.blank > b.blank) {
          reviewFailures.push(`words ${lang} blank increased: ${b.blank} → ${c.blank}`);
        } else if (c.blank < b.blank) {
          notes.push(`words ${lang} blank decreased: ${b.blank} → ${c.blank}`);
        }
      }
    }
    for (const lang of Object.keys(now.words)) {
      if (!base.words[lang]) notes.push(`words language ${lang} is new`);
    }
  }

  if (!now.timeline.main.scenes)
    hardFailures.push("the main timeline has no scenes");
  if (base.character.invitations > 0 && now.character.invitations === 0)
    hardFailures.push("the character lost every invitation scope");
  for (const kind of ["lore", "wiki"] as const) {
    const a = base.document[kind];
    const b = now.document[kind];
    if (a && !b) hardFailures.push(`the ${kind} layering disappeared`);
    if (a && b && differ(a, b)) notes.push(`the ${kind} sample path changed`);
  }

  // Apply approval waivers ONLY if bound to the exact baseline & candidate identities.
  let activeReview = reviewFailures;
  if (approval) {
    const identityMatches =
      approval.baselineSnapshot === base.package.snapshot &&
      approval.baselineDatabaseSha256 === base.package.database.sha256 &&
      approval.candidateSnapshot === now.package.snapshot &&
      approval.candidateDatabaseSha256 === now.package.database.sha256;
    if (!identityMatches) {
      hardFailures.push(
        "approval record does not match the compared baseline/candidate identity",
      );
    } else {
      const waived = new Set(approval.approvedChanges);
      const remaining: string[] = [];
      for (const item of reviewFailures) {
        if (waived.has(item)) {
          notes.push(`[approved] ${item} (${approval.reason})`);
        } else {
          remaining.push(item);
        }
      }
      activeReview = remaining;
    }
  }

  return {
    failures: [...hardFailures, ...activeReview],
    hardFailures,
    reviewFailures: activeReview,
    notes,
  };
}

export type BaselineLoad =
  | { ok: true; baseline: Baseline; sha256: string }
  | { ok: false; reason: string };

/** The top-level sections a baseline must carry for the comparison to run. */
const BASELINE_SECTIONS = [
  "package",
  "catalog",
  "missions",
  "questions",
  "search",
  "timeline",
  "character",
  "document",
] as const;

/**
 * Read a baseline file from a single buffer read so the reported SHA-256 always
 * describes the exact bytes parsed. A missing, unreadable or malformed baseline
 * is reported instead of silently skipping the comparison.
 */
export function loadBaseline(path: string): BaselineLoad {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    return {
      ok: false,
      reason: `baseline ${path} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    return {
      ok: false,
      reason: `baseline ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const base = parsed as Baseline;
  if (
    !base ||
    typeof base !== "object" ||
    Array.isArray(base) ||
    !Array.isArray(base.tools) ||
    BASELINE_SECTIONS.some(
      (s) => typeof base[s] !== "object" || base[s] === null,
    )
  ) {
    return {
      ok: false,
      reason: `baseline ${path} is not a baseline (expected sections: ${BASELINE_SECTIONS.join(", ")}, tools)`,
    };
  }
  return { ok: true, baseline: base, sha256 };
}

// --- harness ----------------------------------------------------------------

interface CallResult {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any>;
  isError?: boolean;
}

/** Digests of the package files the run installed (verified by the installer). */
const packageDigests = (manifest: {
  gzip: Asset;
  database: Asset;
  coverage: Asset;
}): { gzip: Asset; database: Asset; coverage: Asset } => ({
  gzip: manifest.gzip,
  database: manifest.database,
  coverage: manifest.coverage,
});

const client = new Client({ name: "endfield-mcp-accept", version: "1" });
const problems: string[] = [];
let calls = 0;

const expect = (hold: unknown, message: string): void => {
  if (!hold) problems.push(message);
};

async function call(
  name: string,
  args: Record<string, unknown>,
): Promise<CallResult> {
  const result = (await client.callTool({
    name,
    arguments: args,
  })) as CallResult;
  calls++;
  return result;
}

async function dataOf(
  name: string,
  args: Record<string, unknown>,
): Promise<Data> {
  const result = await call(`ef_${name}`, args);
  const text = result.content[0]?.text ?? "";
  assert(
    !result.isError,
    `ef_${name} ${JSON.stringify(args)} failed: ${text.slice(0, 300)}`,
  );
  assert(result.structuredContent, `ef_${name}: no structured content`);
  return result.structuredContent as Data;
}

/** The error text a tool call must answer with. */
async function failText(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const result = await call(`ef_${name}`, args);
  assert(
    result.isError,
    `ef_${name} ${JSON.stringify(args)} was expected to fail`,
  );
  return result.content[0]?.text ?? "";
}

type Data = Record<string, any>;

/** Run an open target the way a reader would. */
async function open(target: Data): Promise<Data> {
  expect(
    typeof target?.tool === "string" && target.tool.startsWith("ef_"),
    "an open call names no tool",
  );
  return dataOf(target.tool.replace(/^ef_/, ""), target.arguments ?? {});
}

const choiceIdOf = (choice: unknown): string =>
  typeof choice === "object" && choice !== null && "id" in choice
    ? String((choice as { id: unknown }).id)
    : String(choice);

/** Follow `continue` to the last page; fails on loops, gaps or duplicate pages. */
async function readAll(
  args: Record<string, unknown>,
): Promise<{
  data: Data;
  pages: number;
  rows: number;
  quests: number;
  scenes: string[];
  sceneIds: string[];
  sources: string[];
  forks: Record<string, string[]>;
  forkPrefixes: Record<string, { via?: string[]; picks?: number[] }>;
}> {
  let cursor: string | undefined;
  let data: Data | undefined;
  let pages = 0;
  let rows = 0;
  let offset = 0;
  let quests = 0;
  const scenes: string[] = [];
  const sceneIds: string[] = [];
  const seenScenes = new Set<string>();
  const sources: string[] = [];
  const seenSources = new Set<string>();
  const forks: Record<string, string[]> = {};
  const forkPrefixes: Record<string, { via?: string[]; picks?: number[] }> = {};
  const seen = new Set<string>();
  let expectedTotal: number | null = null;
  do {
    data = await dataOf("story", { ...args, cursor });
    expect(typeof data.snapshot === "string", "a page carries no snapshot");
    expect(
      data.offset === offset,
      `page ${pages} starts at ${data.offset}, expected ${offset}`,
    );
    if ("total" in data && data.total !== undefined) {
      expect(
        isNonNegInt(data.total),
        `page ${pages} reported invalid total ${String(data.total)}`,
      );
      if (isNonNegInt(data.total)) {
        if (expectedTotal === null) expectedTotal = data.total;
        else {
          expect(
            data.total === expectedTotal,
            `story total changed mid-pagination: ${expectedTotal} → ${data.total}`,
          );
        }
      }
    }
    expect(
      Array.isArray(data.rows) && data.rows.length > 0,
      `page ${pages} has no rows`,
    );
    if (cursor && seen.has(cursor)) {
      expect(false, "a cursor repeated: the reading loops");
      break;
    }
    seen.add(cursor ?? "");
    if (data.next !== null && data.next !== undefined) {
      expect(
        /^[a-f0-9]{12}\.[a-f0-9]{24}\.\d+$/.test(String(data.next)),
        "a cursor does not have the shape <generation>.<binding>.<position>",
      );
      expect(data.continue?.tool === "ef_story", "a page offers no continue call");
      expect(
        !("cursor" in (data.continue?.arguments ?? {})) ||
          data.continue.arguments.cursor === data.next,
        "a continue call carries a foreign cursor",
      );
    }
    for (const row of data.rows as Data[]) {
      expect(
        !JSON.stringify(row).includes("/home/"),
        "a row leaks an absolute path",
      );
      if (row.kind === "quest") quests++;
      if (row.kind === "scene" && typeof row.id === "string") {
        scenes.push(row.id);
        if (!seenScenes.has(row.id)) {
          seenScenes.add(row.id);
          sceneIds.push(row.id);
        }
        if (Array.isArray(row.choices) && row.choices.length >= 2 && !(row.id in forks)) {
          forks[row.id] = row.choices.map(choiceIdOf);
          forkPrefixes[row.id] = {
            ...(Array.isArray(row.via) ? { via: row.via.map(String) } : {}),
            ...(Array.isArray(row.picks) ? { picks: row.picks.map(Number) } : {}),
          };
        }
      }
      if (typeof row.scene === "string") scenes.push(row.scene);
      if (typeof row.src === "string" && row.src && !seenSources.has(row.src)) {
        seenSources.add(row.src);
        sources.push(row.src);
      }
    }
    offset += (data.rows as Data[]).length;
    rows += (data.rows as Data[]).length;
    pages++;
    if (pages >= 20_000) {
      expect(false, "the reading does not terminate");
      break;
    }
  } while ((cursor = data!.next ?? undefined));
  if (expectedTotal !== null) {
    expect(
      rows === expectedTotal,
      `story reading collected ${rows} rows but reported total ${expectedTotal}`,
    );
  }
  return { data: data!, pages, rows, quests, scenes, sceneIds, sources, forks, forkPrefixes };
}

/** Walk every page of `ef_timeline` with strict contiguity and total checks. */
async function readAllTimeline(
  args: Record<string, unknown>,
): Promise<{ total: number; rows: Data[] }> {
  const allRows: Data[] = [];
  let offset = 0;
  let expectedTotal: number | null = null;
  let terminated = false;
  for (let page = 0; page < 1_000; page++) {
    const res = await dataOf("timeline", { ...args, offset });
    const rows = (res.rows ?? []) as Data[];
    if (res.offset !== undefined) {
      expect(
        res.offset === offset,
        `timeline page ${page} started at ${String(res.offset)}, expected ${offset}`,
      );
    }
    expect(
      isNonNegInt(res.total),
      `timeline page ${page} reported invalid total ${String(res.total)}`,
    );
    const pageTotal = isNonNegInt(res.total) ? res.total : rows.length;
    if (expectedTotal === null) {
      expectedTotal = pageTotal;
    } else {
      expect(
        pageTotal === expectedTotal,
        `timeline total changed mid-pagination: ${expectedTotal} → ${pageTotal}`,
      );
    }
    allRows.push(...rows);
    if (res.next === null || res.next === undefined) {
      terminated = true;
      break;
    }
    expect(
      rows.length > 0,
      `timeline page ${page} returned no rows while advertising next=${String(res.next)}`,
    );
    const expectedNext = offset + rows.length;
    expect(
      typeof res.next === "number" && res.next === expectedNext,
      `timeline paging gap at offset ${offset}: expected next=${expectedNext}, got ${String(res.next)}`,
    );
    if (typeof res.next !== "number" || res.next <= offset) break;
    offset = res.next;
  }
  expect(
    terminated,
    "timeline paging hit the 1000-page limit before reaching next=null",
  );
  const total = expectedTotal ?? 0;
  expect(
    allRows.length === total,
    `timeline collected ${allRows.length} rows but reported total ${total}`,
  );
  return { total, rows: allRows };
}

// --- main -------------------------------------------------------------------

async function main(): Promise<void> {
  let packageArg: string | null = null;
  let baselinePath: string | null = null;
  let approvalPath: string | null = null;
  let writeBaseline = false;
  let noBaseline = false;
  let strictBaseline = false;
  let fixtureMode = false;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--baseline") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) {
        console.error("reading-accept: --baseline requires a path");
        process.exit(2);
      }
      baselinePath = val;
    } else if (arg === "--approval") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) {
        console.error("reading-accept: --approval requires a path");
        process.exit(2);
      }
      approvalPath = val;
    } else if (arg === "--write-baseline") writeBaseline = true;
    else if (arg === "--no-baseline") noBaseline = true;
    else if (arg === "--strict-baseline") strictBaseline = true;
    else if (arg === "--fixture") fixtureMode = true;
    else if (arg.startsWith("-")) {
      console.error(`reading-accept: unknown option ${arg}`);
      process.exit(2);
    } else if (packageArg === null) packageArg = arg;
    else {
      console.error("reading-accept: exactly one package directory is expected");
      process.exit(2);
    }
  }
  if (!fixtureMode && !packageArg) {
    console.error(
      "usage: bun run accept:reading -- <package-directory> [--baseline <path>] [--approval <path>] [--strict-baseline] [--write-baseline] [--no-baseline] [--fixture]",
    );
    process.exit(2);
  }
  if (noBaseline && (baselinePath !== null || writeBaseline || strictBaseline || approvalPath !== null)) {
    console.error(
      "reading-accept: --no-baseline cannot be combined with --baseline, --approval, --strict-baseline or --write-baseline",
    );
    process.exit(2);
  }
  if (writeBaseline && (strictBaseline || approvalPath !== null)) {
    console.error(
      "reading-accept: --write-baseline cannot be combined with --strict-baseline or --approval",
    );
    process.exit(2);
  }
  for (const dir of packageArg ? [packageArg] : [])
    if (!existsSync(join(dir, READING_FILES.manifest))) {
      console.error(
        `reading-accept: ${dir} does not hold ${READING_FILES.manifest}`,
      );
      process.exit(2);
    }
  if (fixtureMode && !packageArg) packageArg = null;
  baselinePath ??= join(
    pkgDir,
    "tests",
    "reading",
    fixtureMode ? "baseline-fixture.json" : "baseline.json",
  );

  const entry = process.env.EF_BIN ?? null;
  const entryLabel = entry ?? "bun src/server.ts";
  const progress = (...parts: unknown[]): void =>
    console.error("reading-accept:", ...parts);

  // The comparison belongs to the gate: without an explicit --no-baseline a
  // missing or unusable baseline fails before anything is installed, so a
  // regression can never pass acceptance un-compared.
  let base: Baseline | null = null;
  let baselineSha256: string | null = null;
  let approval: Approval | null = null;
  let approvalSha256: string | null = null;
  if (!noBaseline && !writeBaseline) {
    const loaded = loadBaseline(baselinePath);
    if (!loaded.ok) {
      console.error(`reading-accept: ${loaded.reason}`);
      console.log(
        JSON.stringify(
          {
            ok: false,
            mode: fixtureMode ? "fixture" : "real",
            entry: entryLabel,
            problems: [loaded.reason],
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }
    base = loaded.baseline;
    baselineSha256 = loaded.sha256;
    if (strictBaseline) {
      const missing = validateStrictBaseline(base);
      if (missing.length > 0) {
        const reason = `strict baseline mode requires a baseline carrying ${missing.join(", ")}`;
        console.error(`reading-accept: ${reason}`);
        console.log(
          JSON.stringify(
            {
              ok: false,
              mode: fixtureMode ? "fixture" : "real",
              entry: entryLabel,
              problems: [reason],
            },
            null,
            2,
          ),
        );
        process.exitCode = 1;
        return;
      }
    }
    if (approvalPath !== null) {
      const loadedApproval = loadApproval(approvalPath);
      if (!loadedApproval.ok) {
        console.error(`reading-accept: ${loadedApproval.reason}`);
        console.log(
          JSON.stringify(
            {
              ok: false,
              mode: fixtureMode ? "fixture" : "real",
              entry: entryLabel,
              problems: [loadedApproval.reason],
            },
            null,
            2,
          ),
        );
        process.exitCode = 1;
        return;
      }
      approval = loadedApproval.approval;
      approvalSha256 = loadedApproval.sha256;
    }
  }

  const work = mkdtempSync(join(tmpdir(), "ef-accept-"));
  const home = join(work, "home");

  try {
    const installStarted = performance.now();

    // --- the package: built for the fixture, or taken as given --------------

    let packageDir = packageArg ?? "";
    if (fixtureMode && !packageDir) {
      packageDir = join(work, "fixture-package");
      buildPackage(packageDir, {
        mutate: (db, snapshot) => synthetic(db, snapshot),
      });
      progress("built the synthetic package from the shared fixture");
    }

    // --- (a) install through the official installer into a temporary store --

    const store = new GenerationStore(home);
    const outcome = await store.install(localPackage(packageDir));
    expect(outcome.changed, "the installer did not set the generation as current");
    const info = outcome.info;
    const manifest = info.manifest;
    progress(
      `installed ${info.tag} (snapshot ${info.snapshot.slice(0, 12)}, ${Math.round(manifest.database.bytes / 2 ** 20)} MiB)`,
    );

    // --- (b) structural checks: the installer verified, then verify again ---

    await store.verify();
    progress("structural verification of the installed generation passed");

    // --- the server under test ------------------------------------------------

    await client.connect(
      new StdioClientTransport({
        ...(entry
          ? { command: entry }
          : { command: "bun", args: [join(pkgDir, "src", "server.ts")] }),
        env: {
          EF_STORY_HOME: home,
          EF_STORY_AUTO_INSTALL: "0",
          EF_STORY_UPDATE_HOURS: "0",
          EF_STRUCTURED: "1",
        },
      }),
    );
    const list = await client.listTools();
    expect(
      JSON.stringify([...list.tools.map((t) => t.name).sort()]) ===
        JSON.stringify(TOOL_NAMES),
      `tools/list is ${list.tools.map((t) => t.name).sort().join(",")}`,
    );
    const installMs = Math.round(performance.now() - installStarted);
    const started = performance.now();

    // --- the two questions ----------------------------------------------------

    const mainKind = fixtureMode ? "mission" : "main";
    const mainTarget = fixtureMode
      ? String((await dataOf("catalog", { scope: "mission" })).rows[0]!.id)
      : MAIN_TARGET;
    const invitationTarget = fixtureMode ? FIXTURE_CHARACTER : INVITATION_TARGET;
    progress(`questions: ${mainKind} ${mainTarget}, invitation ${invitationTarget}`);

    const main = await readAll({ kind: mainKind, target: mainTarget });
    expect(
      main.quests === main.data.steps,
      `main question: ${main.quests} quest rows do not match ${main.data.steps} steps`,
    );
    expect(
      main.data.review !== undefined,
      "the main reading ends without a review",
    );
    const mainGuide = await readAll({
      kind: mainKind,
      target: mainTarget,
      guide: true,
      appendix: true,
    });
    expect(
      mainGuide.quests === mainGuide.data.steps,
      "guide+appendix: quest rows do not match steps",
    );
    expect(
      mainGuide.rows >= main.rows,
      "guide+appendix read fewer rows than the default path",
    );
    const invitation = await readAll({
      kind: "invitation",
      target: invitationTarget,
    });
    expect(
      invitation.quests === invitation.data.steps,
      "invitation: quest rows do not match steps",
    );
    const chats = [
      ...new Set(invitation.scenes.filter((id) => id.startsWith("sns_"))),
    ].sort();
    progress(
      `main ${main.pages}p/${main.rows}r, guide+appendix ${mainGuide.pages}p/${mainGuide.rows}r, invitation ${invitation.pages}p/${invitation.rows}r`,
    );

    // --- cross-checks of the questions ----------------------------------------

    // A wrong cursor is refused with restart parameters, and a restart works.
    const corrupt = main.data.next
      ? String(main.data.next).replace(/^.{12}/, "000000000000")
      : `${"0".repeat(12)}.${"a".repeat(24)}.0`;
    const refused = await failText("story", {
      kind: mainKind,
      target: mainTarget,
      cursor: corrupt,
    });
    expect(
      /重新开始/.test(refused),
      "a foreign cursor was not refused with a restart",
    );
    const marker = "请从首页重新开始：";
    try {
      const reopen = JSON.parse(
        refused.slice(refused.indexOf(marker) + marker.length),
      ) as Data;
      expect(reopen.tool === "ef_story", "the reopen call names the wrong tool");
      expect(
        !("cursor" in (reopen.arguments ?? {})),
        "the reopen call still carries a cursor",
      );
      const restart = await dataOf("story", reopen.arguments);
      expect(restart.offset === 0, "the restart did not start at the first page");
    } catch (err) {
      problems.push(`the reopen parameters are unreadable: ${String(err).slice(0, 200)}`);
    }

    // The timeline agrees with the reading, and its scenes open.
    const timeline = await readAllTimeline({ kind: mainKind, target: mainTarget });
    expect(timeline.rows.length > 0, "the main timeline is empty");
    const mainMissions: string[] = [];
    for (const row of timeline.rows) {
      if (!mainMissions.includes(row.mission)) mainMissions.push(row.mission);
      expect(Array.isArray(row.scenes), "a timeline row lists no scenes");
    }
    const firstScene = timeline.rows.flatMap((r) => r.scenes)[0];
    expect(!!firstScene, "the main timeline has no scene to open");
    if (firstScene) {
      const opened = await open(firstScene.open);
      expect(
        Array.isArray(opened.rows),
        "the first timeline scene did not open as a page",
      );
    }
    const timelineInvitation = await readAllTimeline({
      kind: "invitation",
      target: invitationTarget,
    });
    expect(
      timelineInvitation.rows.length > 0,
      "the invitation timeline is empty",
    );

    // --- every mission to its last page ---------------------------------------

    const catalogMission: Data = await dataOf("catalog", { scope: "mission" });
    const missionIds: string[] = (catalogMission.rows as Data[]).map((r) =>
      String(r.id),
    );
    expect(
      (catalogMission.rows as Data[]).every((r) => r.open?.tool === "ef_story"),
      "a catalog mission row offers no way to open it",
    );
    let missionRows = 0;
    let missionPages = 1;
    let stepsMismatches = 0;
    let prevMissionOffset = 0;
    for (let offset = catalogMission.next; offset !== null; ) {
      expect(
        typeof offset === "number" && offset > prevMissionOffset && missionPages < 10_000,
        `mission catalog paging stalled or exceeded limit at offset ${String(offset)}`,
      );
      if (typeof offset !== "number" || offset <= prevMissionOffset || missionPages >= 10_000) {
        break;
      }
      const page = await dataOf("catalog", { scope: "mission", offset });
      expect(page.offset === offset, "the mission catalog skipped rows");
      for (const row of page.rows as Data[]) missionIds.push(String(row.id));
      prevMissionOffset = offset;
      missionPages++;
      offset = page.next;
    }
    progress(`traversing ${missionIds.length} missions`);
    const allMissionForks: Record<string, string[]> = {};
    const allMissionPrefixes: Record<string, { via?: string[]; picks?: number[] }> = {};
    let index = 0;
    for (const id of missionIds) {
      index++;
      try {
        const read = await readAll({ kind: "mission", target: id });
        missionRows += read.rows;
        missionPages += read.pages;
        if (read.quests !== read.data.steps) stepsMismatches++;
        for (const [sceneId, choices] of Object.entries(read.forks)) {
          if (!(sceneId in allMissionForks)) {
            allMissionForks[sceneId] = choices;
            if (read.forkPrefixes[sceneId]) {
              allMissionPrefixes[sceneId] = read.forkPrefixes[sceneId]!;
            }
          }
        }
      } catch (err) {
        problems.push(`mission ${id}: ${String(err).slice(0, 240)}`);
      }
      if (index % 100 === 0) progress(`  ${index}/${missionIds.length} missions`);
    }
    expect(
      stepsMismatches === 0,
      `${stepsMismatches} missions list a step count their rows disagree with`,
    );
    progress(`${missionIds.length} missions, ${missionPages} pages, ${missionRows} rows`);

    // Complete branch inventory across every reachable decision point in every
    // dialogue graph and SNS thread of the verified installed database, plus
    // representative MCP branch-switch smoke checks across all missions/chats.
    const installedDbPath = join(
      home,
      "generations",
      info.snapshot,
      READING_FILES.database,
    );
    const branchAudit = inspectDatabaseBranches(installedDbPath);
    expect(
      branchAudit.integrityErrors.length === 0,
      `database branch integrity errors (${branchAudit.integrityErrors.length}): ${branchAudit.integrityErrors.slice(0, 5).join("; ")}`,
    );
    const branches = branchAudit.branches;
    let branchNote = "no forked scene or thread found";
    const sceneIds = [
      ...new Set(main.scenes.filter((id) => id.startsWith("dlg_"))),
    ];
    const mainScenes = main.sceneIds;
    const mainSources = main.sources;
    const mergedForks: Record<string, string[]> = {
      ...allMissionForks,
      ...main.forks,
      ...invitation.forks,
    };
    const mergedPrefixes: Record<string, { via?: string[]; picks?: number[] }> = {
      ...allMissionPrefixes,
      ...main.forkPrefixes,
      ...invitation.forkPrefixes,
    };
    // Cross-check that every MCP-observed fork is also represented in the DB
    // branch inventory.
    const branchScenes = new Set(
      Object.keys(branches).map((k) => k.split(/#|::/)[0]!),
    );
    for (const sceneId of Object.keys(mergedForks)) {
      expect(
        branchScenes.has(sceneId),
        `MCP fork ${sceneId} missing from full database branch inventory`,
      );
    }
    const dlgForks = Object.entries(mergedForks)
      .filter(([id]) => id.startsWith("dlg_"))
      .sort(([a], [b]) => a.localeCompare(b));
    for (const [id, choices] of dlgForks) {
      const prefixVia = mergedPrefixes[id]?.via ?? [];
      const other = await dataOf("story", {
        kind: "scene",
        target: id,
        choices: [{ id, via: [...prefixVia, choices[1]!] }],
      });
      if (Array.isArray(other.rows) && other.rows.length > 0) {
        branchNote = `${id} via ${choices[1]!}`;
        break;
      }
    }
    if (dlgForks.length > 0) {
      expect(
        !branchNote.startsWith("no forked"),
        `none of ${dlgForks.length} forked dialogue scenes produced lines on their second branch`,
      );
    }
    const firstChatFork = Object.entries(mergedForks)
      .filter(([id]) => id.startsWith("sns_"))
      .sort(([a], [b]) => a.localeCompare(b))[0];
    if (firstChatFork) {
      const [chatId] = firstChatFork;
      const prefixPicks = mergedPrefixes[chatId]?.picks ?? [];
      const other = await readAll({
        kind: "chat",
        target: chatId,
        choices: [{ id: chatId, picks: [...prefixPicks, 2] }],
      });
      expect(other.rows > 0, `the second pick of ${chatId} read nothing`);
      if (branchNote.startsWith("no forked scene")) {
        branchNote = `${chatId} picks [${[...prefixPicks, 2].join(",")}]`;
      }
    } else {
      // Walk all catalog chat pages until one forked standalone chat is exercised.
      const seenChatIds = new Set<string>(chats);
      const chatQueue = [...chats];
      let chatOffset: number | null = 0;
      let chatPages = 0;
      while (chatOffset !== null) {
        const page = await dataOf("catalog", { scope: "chat", offset: chatOffset });
        for (const r of page.rows as Data[]) {
          const cid = String(r.id);
          if (!seenChatIds.has(cid)) {
            seenChatIds.add(cid);
            chatQueue.push(cid);
          }
        }
        chatPages++;
        const nextOffset = typeof page.next === "number" ? page.next : null;
        if (nextOffset !== null) {
          expect(
            nextOffset > chatOffset && chatPages < 10_000,
            `chat catalog paging stalled or exceeded limit at offset ${chatOffset}`,
          );
          if (nextOffset <= chatOffset || chatPages >= 10_000) break;
        }
        chatOffset = nextOffset;
      }
      for (const chatId of chatQueue) {
        const fork = await dataOf("story", { kind: "chat", target: chatId });
        if (Array.isArray(fork.choices) && fork.choices.length >= 2) {
          const prefixPicks = Array.isArray(fork.picks) ? fork.picks.map(Number) : [];
          const other = await readAll({
            kind: "chat",
            target: chatId,
            choices: [{ id: chatId, picks: [...prefixPicks, 2] }],
          });
          expect(other.rows > 0, `the second pick of ${chatId} read nothing`);
          if (branchNote.startsWith("no forked scene")) {
            branchNote = `${chatId} picks [${[...prefixPicks, 2].join(",")}]`;
          }
          break;
        }
      }
    }
    progress(
      `branch check: ${branchNote} (${Object.keys(branches).length} decision points recorded across ${branchScenes.size} scenes)`,
    );

    // --- representative queries of every domain -------------------------------

    // search: literal, speaker and scope filters, regex inside its budget.
    const literal = await dataOf("search", {
      scope: "all",
      query: invitationTarget,
    });
    expect(
      Array.isArray(literal.rows) && literal.rows.length > 0,
      "search finds nothing for the invitation character",
    );
    const firstHit = (literal.rows as Data[])[0]!;
    const textDoc = await open(firstHit.open);
    expect(
      String(textDoc.body ?? "").startsWith(String(firstHit.body ?? " ")),
      "opening the search hit returned another text",
    );
    expect(
      Array.isArray(textDoc.missingLanguages),
      "the text document lists no languages",
    );

    const dlgHits = (await dataOf("search", { scope: "dlg", query: invitationTarget }))
      .rows as Data[];
    let speakerCount = 0;
    const speaker = dlgHits.find((h) => h.origins?.[0]?.actor)?.origins[0]!.actor;
    if (speaker) {
      const bySpeaker = await dataOf("search", {
        scope: "dlg",
        query: invitationTarget,
        speaker: String(speaker),
      });
      speakerCount = (bySpeaker.rows as Data[]).length;
      expect(speakerCount > 0, "the speaker filter found nothing");
    }

    let voiceCount = 0;
    const voices = await dataOf("character", {
      name: invitationTarget,
      section: "voices",
    });
    const voiceBody = (voices.rows as Data[])[0]?.text?.body;
    if (voiceBody) {
      const byVoice = await dataOf("search", {
        scope: "voice",
        query: String(voiceBody),
      });
      voiceCount = (byVoice.rows as Data[]).length;
      const hit = (byVoice.rows as Data[])[0]!;
      expect(
        hit?.origins?.[0]?.open?.tool === "ef_character",
        "a voice hit does not open the character section",
      );
      const reopened = await open(hit.origins[0]!.open);
      expect(
        reopened.rows?.[0]?.text?.src === hit.origins[0]!.src,
        "the reopened voice line is another one",
      );
    }

    const regexStarted = performance.now();
    const regex = await dataOf("search", {
      scope: "dlg",
      query: `^.{0,40}${invitationTarget.slice(0, 2)}`,
      mode: "regex",
    });
    const regexMs = Math.round(performance.now() - regexStarted);
    expect(regexMs < 10_000, `the bounded regex took ${regexMs}ms`);
    expect(
      Array.isArray(regex.rows) && regex.rows.length > 0,
      "the bounded regex found nothing",
    );
    // The catastrophic pattern must return promptly, whichever way the server
    // answers: a bounded result, or the budget abort as an error.
    const bounded = performance.now();
    const probe = await call("ef_search", {
      scope: "all",
      query: "(a+)+$",
      mode: "regex",
      lang: "EN",
    });
    const probeMs = Math.round(performance.now() - bounded);
    const probeText = probe.content[0]?.text ?? "";
    expect(
      !probe.isError || probeText.includes("时间预算"),
      `the catastrophic regex neither answered nor aborted on its budget: ${probeText.slice(0, 120)}`,
    );
    expect(
      probeMs < 10_000,
      `the catastrophic regex probe took ${probeMs}ms`,
    );
    progress(
      `search: literal ${(literal.rows as Data[]).length}, speaker ${speakerCount}, voice ${voiceCount}, regex ${(regex.rows as Data[]).length} in ${regexMs}ms, catastrophic ${probe.isError ? "aborted by the budget" : "answered"} in ${probeMs}ms`,
    );

    // catalog: every scope answers; lore and wiki are browsed level by level.
    const catalog: Baseline["catalog"] = {};
    for (const scope of ["mission", "character", "chat", "main"] as const) {
      const page = await dataOf("catalog", { scope });
      const rows = page.rows as Data[];
      catalog[scope] = {
        total: Number(page.total ?? rows.length),
        sample: rows.slice(0, 5).map((r) => String(r.id ?? "")),
      };
      expect(
        rows.every((r) => String(r.open?.tool ?? "").startsWith("ef_")),
        `catalog ${scope}: a row offers no way to open it`,
      );
    }
    const invitationCatalog = await dataOf("catalog", {
      scope: "invitation",
      query: invitationTarget,
    });
    catalog.invitation = {
      total: Number(
        invitationCatalog.total ?? (invitationCatalog.rows as Data[]).length,
      ),
      sample: (invitationCatalog.rows as Data[])
        .slice(0, 5)
        .map((r) => String(r.id ?? "")),
    };

    const layering = async (
      scope: "lore" | "wiki",
    ): Promise<{ category: string; group: string; item: string } | null> => {
      const categories = await call("ef_catalog", { scope });
      if (categories.isError) {
        progress(
          `catalog ${scope}: ${String(categories.content[0]?.text).slice(0, 60)}`,
        );
        return null;
      }
      const category = ((categories.structuredContent as Data).rows as Data[])[0];
      if (!category) return null;
      const groups = await dataOf("catalog", {
        scope,
        parent: String(category.categoryId),
      });
      const group = (groups.rows as Data[])[0];
      if (!group) return null;
      const items = await dataOf("catalog", {
        scope,
        parent: String(group.firstLvId ?? group.groupId),
      });
      const item = (items.rows as Data[])[0];
      if (!item) return null;
      const doc = await dataOf("document", {
        kind: scope,
        target: String(item.itemId ?? item.entryId),
      });
      expect(
        Array.isArray(doc.rows) && doc.rows.length > 0,
        `the ${scope} document opened empty`,
      );
      return {
        category: String(category.categoryId),
        group: String(group.firstLvId ?? group.groupId),
        item: String(item.itemId ?? item.entryId),
      };
    };
    const lorePath = await layering("lore");
    const wikiPath = await layering("wiki");
    if (!fixtureMode) {
      expect(!!lorePath, "the lore catalog did not lead to a document");
      expect(!!wikiPath, "the wiki catalog did not lead to a document");
    }

    // character: voices with their unlock conditions, archives, stories.
    const basic = await dataOf("character", {
      name: invitationTarget,
      section: "basic",
    });
    expect(/^chr_/.test(String(basic.id)), "the character has no id");
    const archives = await dataOf("character", {
      name: invitationTarget,
      section: "archives",
    });
    const stories = await dataOf("character", {
      name: invitationTarget,
      section: "stories",
    });
    expect(
      (voices.rows as Data[]).length > 0,
      "the character has no voice lines",
    );
    expect(
      /解锁|条件|默认/.test(String((voices.rows as Data[])[0]!.condition)),
      "a voice line reports no unlock condition",
    );

    // document: a dialog graph and its records.
    const graphId = sceneIds[0];
    let sceneRecords = 0;
    if (graphId) {
      const scene = await dataOf("document", { kind: "scene", target: graphId });
      sceneRecords = Number(scene.total ?? (scene.rows as Data[]).length);
      expect(scene.read?.tool === "ef_story", "the scene document offers no reading");
    }
    expect(
      /未找到/.test(
        await failText("document", { kind: "text", target: "not-a-key" }),
      ),
      "an unknown text key did not answer with the Chinese not-found",
    );

    // --- default text-mode smoke (no EF_STRUCTURED) ---------------------------
    const textClient = new Client({ name: "endfield-mcp-accept-text", version: "1" });
    let textModeChecks = 0;
    try {
      await textClient.connect(
        new StdioClientTransport({
          ...(entry
            ? { command: entry }
            : { command: "bun", args: [join(pkgDir, "src", "server.ts")] }),
          env: {
            PATH: process.env.PATH ?? "",
            EF_STORY_HOME: home,
            EF_STORY_AUTO_INSTALL: "0",
            EF_STORY_UPDATE_HOURS: "0",
          },
        }),
      );
      const callMd = async (name: string, args: Record<string, unknown>): Promise<string> => {
        const res = (await textClient.callTool({ name, arguments: args })) as CallResult;
        calls++;
        textModeChecks++;
        expect(!res.isError, `default-mode ${name} failed: ${(res.content[0]?.text ?? "").slice(0, 120)}`);
        expect(res.structuredContent === undefined, `default-mode ${name} unexpectedly included structuredContent`);
        return res.content[0]?.text ?? "";
      };
      const mainMd = await callMd("ef_story", { kind: mainKind, target: mainTarget });
      if (main.pages > 1) {
        expect(/下次调用：/.test(mainMd), "default-mode story page omits next-call JSON");
      }
      if (firstScene?.open?.tool === "ef_story") {
        const openedMd = await callMd("ef_story", firstScene.open.arguments as Record<string, unknown>);
        expect(openedMd.includes("状态："), "default-mode scene page omits status line");
      }
      for (const id of sceneIds.slice(0, 40)) {
        const probe = await dataOf("story", { kind: "scene", target: id });
        if (probe.next) {
          const md1 = await callMd("ef_story", { kind: "scene", target: id });
          const nextMatch = md1.match(/续读下一页：调用 `ef_story`，参数：\s*```json\s*(\{[^\n]+\})\s*```/);
          expect(!!nextMatch, `default-mode paged scene ${id} omits continue JSON`);
          if (nextMatch) {
            const md2 = await callMd("ef_story", JSON.parse(nextMatch[1]!) as Record<string, unknown>);
            expect(md2.includes("状态："), `default-mode paged scene ${id} page 2 omits status`);
          }
          break;
        }
      }
      if (!branchNote.startsWith("no forked")) {
        const [forkId] = branchNote.split(" ");
        const forkKind = forkId!.startsWith("sns_") ? "chat" : "scene";
        let forkMd = await callMd("ef_story", { kind: forkKind, target: forkId });
        for (let page = 0; page < 10 && !forkMd.includes("分支选择（共"); page++) {
          const nextMatch = forkMd.match(/续读下一页：调用 `ef_story`，参数：\s*```json\s*(\{[^\n]+\})\s*```/);
          if (!nextMatch) break;
          forkMd = await callMd("ef_story", JSON.parse(nextMatch[1]!) as Record<string, unknown>);
        }
        if (forkMd.includes("分支选择（共")) {
          const callMatch = forkMd.match(/`(\{"tool":"ef_story","arguments":.*?\}\})`/);
          expect(!!callMatch, `default-mode forked ${forkKind} ${forkId} omits branch call JSON`);
          if (callMatch) {
            const parsedCall = JSON.parse(callMatch[1]!) as Data;
            await callMd(String(parsedCall.tool), parsedCall.arguments as Record<string, unknown>);
          }
        } else {
          expect(false, `default-mode forked ${forkKind} ${forkId} reached end without branch actions`);
        }
      }
      progress(`default text mode: ${textModeChecks} calls passed`);
    } finally {
      await textClient.close().catch(() => undefined);
    }

    // --- the summary and the baseline -----------------------------------------

    // Hash the verified installed manifest copy so the report never re-reads
    // mutable source files outside the installed generation.
    const manifestSha256 = createHash("sha256")
      .update(readFileSync(join(info.dir, READING_FILES.manifest)))
      .digest("hex");
    const digests = packageDigests(manifest);
    const observed: Baseline = {
      package: {
        snapshot: info.snapshot,
        rules: manifest.rules,
        res: manifest.versions.res,
        revision: manifest.revision,
        gzip: digests.gzip,
        database: digests.database,
        coverage: digests.coverage,
      },
      tools: TOOL_NAMES,
      catalog,
      missions: {
        traversed: missionIds.length,
        rows: missionRows,
        pages: missionPages,
      },
      questions: {
        main: {
          target: mainTarget,
          kind: mainKind,
          scope: String(main.data.scope),
          missions: mainMissions,
          rows: main.rows,
          steps: Number(main.data.steps),
          pages: main.pages,
        },
        mainGuide: {
          rows: mainGuide.rows,
          steps: Number(mainGuide.data.steps),
          pages: mainGuide.pages,
        },
        invitation: {
          target: invitationTarget,
          kind: "invitation",
          scope: String(invitation.data.scope),
          rows: invitation.rows,
          steps: Number(invitation.data.steps),
          pages: invitation.pages,
          chats,
        },
      },
      search: {
        literal: (literal.rows as Data[]).length,
        speaker: speakerCount,
        voice: voiceCount,
        regex: (regex.rows as Data[]).length,
      },
      timeline: {
        main: {
          rows: timeline.total,
          scenes: timeline.rows.reduce(
            (n, r) => n + (Array.isArray(r.scenes) ? r.scenes.length : 0),
            0,
          ),
        },
        invitation: { rows: timelineInvitation.total },
      },
      character: {
        voices: Number(voices.total ?? (voices.rows as Data[]).length),
        archives: Number(archives.total ?? (archives.rows as Data[]).length),
        stories: Number(stories.total ?? (stories.rows as Data[]).length),
        invitations: (stories.invitations as Data[]).length,
      },
      document: {
        scene: sceneRecords,
        translations: Object.keys(textDoc.translations ?? {}).length,
        lore: lorePath,
        wiki: wikiPath,
      },
      keySets: {
        mainScenes,
        mainSources,
        branches,
      },
      words: readWordStats(
        join(home, "generations", info.snapshot, "endfield.sqlite"),
      ),
    };

    let comparison: Comparison = {
      failures: [],
      hardFailures: [],
      reviewFailures: [],
      notes: [],
    };
    let wrote: string | null = null;
    let compared: string | null = null;
    if (writeBaseline) {
      if (problems.length) {
        console.error(
          "reading-accept: refusing to write a baseline over failed checks",
        );
      } else {
        writeFileSync(baselinePath!, JSON.stringify(observed, null, 2) + "\n");
        wrote = baselinePath!;
        progress(`baseline written to ${basename(baselinePath!)}`);
      }
    } else if (noBaseline) {
      comparison.notes.push("comparison skipped on request (--no-baseline)");
    } else {
      compared = baselinePath!;
      comparison = compareBaseline(base!, observed, approval);
    }

    const failures = [...problems, ...comparison.failures];
    const runtimeMs = Math.round(performance.now() - started);
    console.log(
      JSON.stringify(
        {
          ok: failures.length === 0,
          mode: fixtureMode ? "fixture" : "real",
          package: {
            snapshot: observed.package.snapshot,
            tag: info.tag,
            rules: observed.package.rules,
            res: observed.package.res,
            revision: observed.package.revision,
            databaseBytes: observed.package.database.bytes,
            databaseSha256: observed.package.database.sha256,
            gzipSha256: observed.package.gzip.sha256,
            coverageSha256: observed.package.coverage.sha256,
            manifestSha256,
          },
          entry: entryLabel,
          calls,
          installMs,
          runtimeMs,
          counts: {
            catalog: Object.fromEntries(
              Object.entries(observed.catalog).map(([k, v]) => [k, v.total]),
            ),
            missions: observed.missions,
            questions: observed.questions,
            search: observed.search,
            timeline: observed.timeline,
            character: observed.character,
            document: observed.document,
          },
          baseline: {
            compared,
            strictBaseline,
            baselineSnapshot: base?.package.snapshot ?? null,
            baselineDatabaseSha256: base?.package.database.sha256 ?? null,
            baselineSha256,
            wrote,
            approval: approvalPath,
            approvalSha256,
            failures: comparison.failures,
            hardFailures: comparison.hardFailures,
            reviewFailures: comparison.reviewFailures,
            notes: comparison.notes,
          },
          problems: failures,
        },
        null,
        2,
      ),
    );
    if (failures.length) process.exitCode = 1;
  } catch (err) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          mode: fixtureMode ? "fixture" : "real",
          entry: entryLabel,
          problems: [String(err instanceof Error ? err.stack ?? err.message : err)],
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => undefined);
    await removeScratch(work);
  }
}

if (import.meta.main) await main();
