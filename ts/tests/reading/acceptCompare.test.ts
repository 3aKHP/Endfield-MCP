/**
 * The comparison rules of the acceptance gate, on synthetic baselines: a
 * category that goes to zero fails, growth passes with a note, a broken
 * order fails, and an empty baseline category stays acceptable.
 */

import { describe, expect, test } from "bun:test";
import { compareBaseline, type Baseline } from "../../scripts/reading-accept.js";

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
});
