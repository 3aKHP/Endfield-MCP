/**
 * The comparison rules of the acceptance gate, on synthetic baselines: a
 * category that goes to zero fails, growth passes with a note, a broken
 * order fails, and an empty baseline category stays acceptable.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareBaseline,
  inspectDatabaseBranches,
  loadApproval,
  readDatabaseBranches,
  validateStrictBaseline,
  type Approval,
  type Baseline,
} from "../../scripts/reading-accept.js";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { READING_FILES } from "../../src/reading/contract.js";
import { buildPackage, rmTemp } from "./helpers.js";
import { synthetic } from "./synthetic.js";

const asset = (bytes: number): { bytes: number; sha256: string } => ({
  bytes,
  sha256: "a".repeat(64),
});

/** A synthetic baseline with two populated catalog scopes and one empty one. */
const baseline = (over: Partial<Baseline> = {}): Baseline => ({
  package: {
    snapshot: "b".repeat(64),
    rules: 1,
    res: "initial_1_main_1",
    revision: 1,
    gzip: asset(10),
    database: asset(20),
    coverage: asset(30),
  },
  tools: ["ef_search", "ef_catalog"],
  catalog: {
    mission: { total: 3, sample: ["m1", "m2", "m3"] },
    chat: { total: 5, sample: ["s1"] },
    lore: { total: 0, sample: [] },
  },
  missions: { traversed: 3, rows: 30, pages: 4 },
  questions: {
    main: {
      target: "1.0",
      kind: "main",
      scope: "1.0",
      missions: ["ma", "mb"],
      rows: 10,
      steps: 2,
      pages: 1,
    },
    mainGuide: { rows: 12, steps: 2, pages: 1 },
    invitation: {
      target: "甲",
      kind: "invitation",
      scope: "mc",
      rows: 6,
      steps: 1,
      pages: 1,
      chats: ["sns_1"],
    },
  },
  search: { literal: 4, speaker: 2, voice: 1, regex: 3 },
  timeline: { main: { rows: 2, scenes: 3 }, invitation: { rows: 1 } },
  character: { voices: 5, archives: 2, stories: 3, invitations: 1 },
  document: {
    scene: 4,
    translations: 3,
    lore: { category: "cat", group: "grp", item: "itm" },
    wiki: null,
  },
  ...over,
});

describe("acceptance comparison", () => {
  test("an identical summary passes without notes", () => {
    const { failures, notes } = compareBaseline(baseline(), baseline());
    expect(failures).toEqual([]);
    expect(notes).toEqual([]);
  });

  test("a category that goes to zero fails", () => {
    const now = baseline();
    now.catalog.mission.total = 0;
    now.catalog.mission.sample = [];
    const { failures } = compareBaseline(baseline(), now);
    expect(failures.some((f) => f.includes("mission") && f.includes("empty"))).toBe(
      true,
    );
  });

  test("a category that disappears fails", () => {
    const now = baseline();
    delete now.catalog.chat;
    const { failures } = compareBaseline(baseline(), now);
    expect(failures.some((f) => f.includes("chat"))).toBe(true);
  });

  test("an empty baseline category stays acceptable", () => {
    const now = baseline();
    now.catalog.lore = { total: 7, sample: ["c"] };
    const { failures } = compareBaseline(baseline(), now);
    expect(failures).toEqual([]);
  });

  test("growth passes with a note", () => {
    const now = baseline();
    now.missions.rows = 36;
    now.catalog.mission.total = 4;
    now.search.literal = 9;
    const { failures, notes } = compareBaseline(baseline(), now);
    expect(failures).toEqual([]);
    expect(notes.some((n) => n.includes("mission rows") && n.includes("grew"))).toBe(
      true,
    );
    expect(notes.some((n) => n.includes("catalog mission"))).toBe(true);
    expect(notes.some((n) => n.includes("search literal"))).toBe(true);
  });

  test("a broken mission order fails", () => {
    const now = baseline();
    now.questions.main.missions = ["mb", "ma"];
    const { failures } = compareBaseline(baseline(), now);
    expect(failures.some((f) => f.includes("order changed"))).toBe(true);
  });

  test("a moved key scope fails", () => {
    const now = baseline();
    now.questions.invitation.scope = "mx";
    const { failures } = compareBaseline(baseline(), now);
    expect(failures.some((f) => f.includes("invitation scope moved"))).toBe(true);
  });

  test("a changed tool list fails", () => {
    const now = baseline();
    now.tools = ["ef_search"];
    const { failures } = compareBaseline(baseline(), now);
    expect(failures.some((f) => f.includes("tool list"))).toBe(true);
  });

  test("a different package is only a note", () => {
    const now = baseline();
    now.package.snapshot = "c".repeat(64);
    now.package.database = asset(21);
    const { failures, notes } = compareBaseline(baseline(), now);
    expect(failures).toEqual([]);
    expect(notes.some((n) => n.includes("snapshot"))).toBe(true);
    expect(notes.some((n) => n.includes("database digest"))).toBe(true);
  });

  test("halved chat, mission rows, and main rows fail with three specific regressions", () => {
    const doubled = baseline();
    doubled.catalog.chat.total = 804;
    doubled.missions.rows = 100590;
    doubled.questions.main.rows = 4028;

    const observed = baseline();
    observed.catalog.chat.total = 402;
    observed.missions.rows = 50295;
    observed.questions.main.rows = 2014;

    const result = compareBaseline(doubled, observed);
    expect(result.hardFailures).toEqual([]);
    expect(result.reviewFailures).toHaveLength(3);
    expect(result.failures).toContain("catalog chat dropped: 804 → 402");
    expect(result.failures).toContain("mission rows dropped: 100590 → 50295");
    expect(result.failures).toContain("main rows dropped: 4028 → 2014");
  });

  test("pure paging shift and gzip-only change do not fail", () => {
    const now = baseline();
    now.missions.pages = 6;
    now.questions.main.pages = 3;
    now.package.gzip = { bytes: 11, sha256: "f".repeat(64) };
    const { failures, notes } = compareBaseline(baseline(), now);
    expect(failures).toEqual([]);
    expect(notes.some((n) => n.includes("mission pages"))).toBe(true);
    expect(notes.some((n) => n.includes("gzip digest"))).toBe(true);
  });

  test("removed source, lost branch, or swapped scenes fail even if total grew", () => {
    const base = baseline({
      keySets: {
        mainScenes: ["dlg_1", "dlg_2", "dlg_3"],
        mainSources: ["DialogTextTable/a", "DialogTextTable/b"],
        branches: { dlg_1: ["n2", "n3"] },
      },
    });

    const removedSrc = structuredClone(base);
    removedSrc.missions.rows = 50; // total grew
    removedSrc.keySets!.mainSources = [
      "DialogTextTable/b",
      "DialogTextTable/c",
      "DialogTextTable/d",
    ];
    const r1 = compareBaseline(base, removedSrc);
    expect(r1.failures.some((f) => f.includes("DialogTextTable/a"))).toBe(true);

    const lostBranch = structuredClone(base);
    lostBranch.missions.rows = 50;
    lostBranch.keySets!.branches = { dlg_1: ["n2", "n4"] };
    const r2 = compareBaseline(base, lostBranch);
    expect(r2.failures.some((f) => f.includes("dlg_1:n3"))).toBe(true);

    const swappedScenes = structuredClone(base);
    swappedScenes.keySets!.mainScenes = ["dlg_2", "dlg_1", "dlg_3"];
    const r3 = compareBaseline(base, swappedScenes);
    expect(r3.failures.some((f) => f.includes("dlg_1↔dlg_2"))).toBe(true);

    const removedChat = structuredClone(base);
    removedChat.questions.invitation.chats = ["sns_2"];
    const r4 = compareBaseline(base, removedChat);
    expect(r4.failures.some((f) => f.includes("sns_1"))).toBe(true);
  });

  test("search drop and zeroed domain are diagnosed distinctly", () => {
    const droppedSearch = baseline();
    droppedSearch.search.literal = 2;
    const r1 = compareBaseline(baseline(), droppedSearch);
    expect(r1.failures).toContain("search literal dropped: 4 → 2");

    const zeroDomain = baseline();
    zeroDomain.catalog.chat.total = 0;
    const r2 = compareBaseline(baseline(), zeroDomain);
    expect(r2.hardFailures).toContain("catalog scope chat is empty");
  });

  test("blanked text body fails even when key, row count, and other languages match", () => {
    const base = baseline({
      words: {
        CN: { total: 100, nonEmpty: 100, blank: 0 },
        EN: { total: 100, nonEmpty: 100, blank: 0 },
      },
    });
    const blanked = structuredClone(base);
    blanked.words!.EN = { total: 100, nonEmpty: 99, blank: 1 };
    const r = compareBaseline(base, blanked);
    expect(r.hardFailures).toEqual([]);
    expect(r.reviewFailures).toContain("words EN non-empty dropped: 100 → 99");
    expect(r.reviewFailures).toContain("words EN blank increased: 0 → 1");

    const droppedLang = structuredClone(base);
    delete droppedLang.words!.EN;
    const r2 = compareBaseline(base, droppedLang);
    expect(r2.hardFailures).toContain("words language EN disappeared");

    const missingWords = structuredClone(base);
    delete missingWords.words;
    const r3 = compareBaseline(base, missingWords);
    expect(r3.reviewFailures).toContain(
      "candidate summary is missing words integrity counts required by baseline",
    );

    const compensated = structuredClone(base);
    compensated.words!.EN = { total: 101, nonEmpty: 100, blank: 1 };
    const r4 = compareBaseline(base, compensated);
    expect(r4.reviewFailures).toEqual(["words EN blank increased: 0 → 1"]);
  });

  test("appending a main mission is pure growth while removing or swapping fails", () => {
    const appended = baseline();
    appended.questions.main.missions = ["ma", "mb", "mc"];
    const rAppended = compareBaseline(baseline(), appended);
    expect(rAppended.failures).toEqual([]);
    expect(rAppended.notes.some((n) => n.includes("missions grew"))).toBe(true);

    const removed = baseline();
    removed.questions.main.missions = ["ma"];
    const rRemoved = compareBaseline(baseline(), removed);
    expect(rRemoved.reviewFailures.some((f) => f.includes("missions removed"))).toBe(true);
  });

  test("validateStrictBaseline rejects coerced non-strings and missing counts; readDatabaseBranches catches compensated losses", () => {
    const bad = structuredClone(baseline({
      keySets: {
        mainScenes: ["dlg_1"],
        mainSources: ["src_1"],
        branches: { "dlg_1#n1": ["n2", "n3"] },
      },
      words: { CN: { total: 10, nonEmpty: 10, blank: 0 } },
    })) as unknown as Record<string, any>;
    bad.package.database.sha256 = ["a".repeat(64)];
    expect(validateStrictBaseline(bad as Baseline).some((m) => m.includes("database.sha256"))).toBe(true);

    const missingVoices = structuredClone(baseline({
      keySets: {
        mainScenes: ["dlg_1"],
        mainSources: ["src_1"],
        branches: { "dlg_1#n1": ["n2", "n3"] },
      },
      words: { CN: { total: 10, nonEmpty: 10, blank: 0 } },
    })) as unknown as Record<string, any>;
    delete missingVoices.character.voices;
    expect(validateStrictBaseline(missingVoices as Baseline).some((m) => m.includes("character.voices"))).toBe(true);
    const cmpMissing = compareBaseline(missingVoices as Baseline, baseline());
    expect(cmpMissing.hardFailures.some((f) => f.includes("character voices"))).toBe(true);

    // Missing required catalog scope (e.g. chat) fails strict baseline validation.
    const missingChatScope = structuredClone(baseline({
      keySets: {
        mainScenes: ["dlg_1"],
        mainSources: ["src_1"],
        branches: { "dlg_1#n1": ["n2", "n3"] },
      },
      words: { CN: { total: 10, nonEmpty: 10, blank: 0 } },
    }));
    delete missingChatScope.catalog.chat;
    expect(
      validateStrictBaseline(missingChatScope).some((m) => m.includes("required catalog scope chat")),
    ).toBe(true);

    // Full branch inventory includes dlg_pref_1::entry, dlg_tmain1_1#n1, and sns_tmain1_1#2,
    // catches compensated successor swaps, AND rejects dangling SNS choice destinations.
    const tmp = mkdtempSync(join(tmpdir(), "ef-branches-"));
    try {
      const pkg = join(tmp, "pkg");
      buildPackage(pkg, { mutate: synthetic });
      const dbPath = join(tmp, "f.sqlite");
      writeFileSync(
        dbPath,
        Bun.gunzipSync(new Uint8Array(readFileSync(join(pkg, READING_FILES.gzip)))),
      );
      const audit1 = inspectDatabaseBranches(dbPath);
      expect(audit1.integrityErrors).toEqual([]);
      const b1 = audit1.branches;
      expect("dlg_pref_1::entry" in b1).toBe(true);
      expect(Object.keys(b1).some((k) => k.startsWith("dlg_tmain1_1#"))).toBe(true);
      expect(Object.keys(b1).some((k) => k.startsWith("sns_tmain1_1#"))).toBe(true);

      const rw = new Database(dbPath);
      const row = rw
        .query<{ data: string }, [string]>("select data from graph where id=?")
        .get("dlg_tmain1_1")!;
      const mutated = row.data.replaceAll('"n3"', '"n4"');
      rw.query("update graph set data=? where id=?").run(mutated, "dlg_tmain1_1");
      const snsRow = rw
        .query<{ data: string }, [string]>("select data from sns where id=?")
        .get("sns_tmain1_1")!;
      const snsData = JSON.parse(snsRow.data) as { nodes: Record<string, { choices?: Array<{ to: unknown }> }> };
      snsData.nodes["2"]!.choices![1]!.to = "nonexistent_node_999";
      rw.query("update sns set data=? where id=?").run(JSON.stringify(snsData), "sns_tmain1_1");
      rw.close();

      const audit2 = inspectDatabaseBranches(dbPath);
      expect(audit2.integrityErrors.some((e) => e.includes("nonexistent_node_999"))).toBe(true);
      const b2 = audit2.branches;
      const baseSummary = baseline({
        keySets: { mainScenes: ["dlg_tmain1_1"], mainSources: ["s1"], branches: b1 },
      });
      const candSummary = baseline({
        keySets: { mainScenes: ["dlg_tmain1_1"], mainSources: ["s1"], branches: b2 },
      });
      const diff = compareBaseline(baseSummary, candSummary);
      expect(diff.reviewFailures.some((f) => f.includes("dlg_tmain1_1#") && f.includes(":n3"))).toBe(true);
    } finally {
      rmTemp(tmp);
    }
  });

  test("approval waives exact review findings only for matching generations and blocks reuse", () => {
    const base = baseline();
    const candidate = baseline();
    candidate.package.snapshot = "c".repeat(64);
    candidate.package.database = { bytes: 25, sha256: "d".repeat(64) };
    candidate.missions.rows = 28;

    const approval: Approval = {
      schema: "efdp-reading-approval/1",
      reason: "official revision removed 2 obsolete stub lines",
      baselineSnapshot: base.package.snapshot,
      baselineDatabaseSha256: base.package.database.sha256,
      candidateSnapshot: candidate.package.snapshot,
      candidateDatabaseSha256: candidate.package.database.sha256,
      approvedChanges: ["mission rows dropped: 30 → 28"],
    };

    const ok = compareBaseline(base, candidate, approval);
    expect(ok.failures).toEqual([]);
    expect(ok.notes.some((n) => n.includes("[approved]"))).toBe(true);

    // Reusing the exact same approval on a different baseline DB MUST block.
    const otherBase = structuredClone(base);
    otherBase.package.database = { bytes: 20, sha256: "f".repeat(64) };
    const blockedBase = compareBaseline(otherBase, candidate, approval);
    expect(blockedBase.hardFailures.some((f) => f.includes("approval record does not match"))).toBe(true);

    // Reusing the exact same approval on a different candidate MUST block.
    const other = structuredClone(candidate);
    other.package.database = { bytes: 26, sha256: "e".repeat(64) };
    const blocked = compareBaseline(base, other, approval);
    expect(blocked.hardFailures.some((f) => f.includes("approval record does not match"))).toBe(true);
    expect(blocked.failures.some((f) => f.includes("mission rows dropped"))).toBe(true);

    // Approval can never waive a hard failure.
    const hard = structuredClone(candidate);
    hard.catalog.chat.total = 0;
    const hardBlocked = compareBaseline(base, hard, approval);
    expect(hardBlocked.hardFailures).toContain("catalog scope chat is empty");
  });
});

describe("approval record validation", () => {
  let root = "";
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ef-approval-"));
  });
  afterAll(() => {
    if (root) rmTemp(root);
  });

  test("rejects wildcard, empty approvedChanges, or missing baselineDatabaseSha256", () => {
    const wildcard = join(root, "wild.json");
    writeFileSync(
      wildcard,
      JSON.stringify({
        schema: "efdp-reading-approval/1",
        reason: "blanket",
        baselineSnapshot: "a".repeat(64),
        baselineDatabaseSha256: "d".repeat(64),
        candidateSnapshot: "b".repeat(64),
        candidateDatabaseSha256: "c".repeat(64),
        approvedChanges: ["*"],
      }),
    );
    expect(loadApproval(wildcard).ok).toBe(false);

    const empty = join(root, "empty.json");
    writeFileSync(
      empty,
      JSON.stringify({
        schema: "efdp-reading-approval/1",
        reason: "none",
        baselineSnapshot: "a".repeat(64),
        baselineDatabaseSha256: "d".repeat(64),
        candidateSnapshot: "b".repeat(64),
        candidateDatabaseSha256: "c".repeat(64),
        approvedChanges: [],
      }),
    );
    expect(loadApproval(empty).ok).toBe(false);

    const missingBaseDb = join(root, "no-base-db.json");
    writeFileSync(
      missingBaseDb,
      JSON.stringify({
        schema: "efdp-reading-approval/1",
        reason: "missing baseline DB digest",
        baselineSnapshot: "a".repeat(64),
        candidateSnapshot: "b".repeat(64),
        candidateDatabaseSha256: "c".repeat(64),
        approvedChanges: ["mission rows dropped: 30 → 28"],
      }),
    );
    expect(loadApproval(missingBaseDb).ok).toBe(false);
  });
});
