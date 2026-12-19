import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  playback,
  scriptLocations,
} from "../../../src/reading/dialog/playback.js";
import { eventPaths } from "../../../src/reading/levels.js";
import { MAIN_11 } from "../../../src/reading/missions.js";
import { SnapshotReader } from "../../../src/reading/reader.js";
import { searchWords } from "../../../src/reading/words.js";
import { readThrough } from "../../../src/reading/story.js";
import { timeline, timelinePage } from "../../../src/reading/timeline.js";

// Runs only against a real snapshot named by EF_STORY_DB, read-only; skipped
// otherwise, so CI never needs data. The numbers below are those of the
// snapshot the reading rules were validated on; a new snapshot must account
// for every difference before they change.
const DB = process.env.EF_STORY_DB;
let r: SnapshotReader;

const search = (
  query: string,
  lang = "CN",
  offset = 0,
  limit = 20,
  kind?: Parameters<typeof searchWords>[1]["kind"],
) => searchWords(r.db, { query, lang, offset, limit, kind });
const related = (prefix: string) =>
  r
    .graphIds(prefix)
    .map((id) => ({ id, locations: scriptLocations(r.db, id) }));
const source = (scene: string, lang = "CN") => r.records(scene, lang);
const evidence = () => r.levels().byScene;

function pages(scope: string, size: number, guide = false) {
  let cursor = "";
  const rows: Array<Record<string, unknown>> = [];
  do {
    const p = readThrough(r, scope, cursor, [], size, true, guide);
    if (p.offset !== rows.length) throw Error("bad offset");
    rows.push(...p.rows);
    cursor = p.next ?? "";
  } while (cursor);
  return rows;
}

// Snapshot-specific counts approved after cross-generation review. Keyed by
// full 64-hex snapshot ID so historical samples and published releases never
// share mutable numbers. An unknown snapshot still runs every semantic
// assertion and prints pending differences against r1 instead of silently
// adopting r1's counts as expected.
interface SnapshotCounts {
  label: string;
  missionSteps: number;
  snsNodes: number;
  wordsPerLang: number;
  cnLinkedWords: number;
}

const KNOWN_SNAPSHOTS: Record<string, SnapshotCounts> = {
  e4d32de96a4ce5157cc1e82e339ef5ba7bafcefed94ea950bd1643abefdad5a3: {
    label: "historical-sample",
    missionSteps: 5306,
    snsNodes: 7665,
    wordsPerLang: 175554,
    cnLinkedWords: 168646,
  },
  "869ef7172a8208aff20c410bfbaed5d9b97e6582d9a8830223a952faa56761fa": {
    label: "reading-initial_12641590-7_main_12641590-7-r1",
    missionSteps: 5314,
    snsNodes: 7840,
    wordsPerLang: 176833,
    cnLinkedWords: 169921,
  },
};

const R1_SNAPSHOT =
  "869ef7172a8208aff20c410bfbaed5d9b97e6582d9a8830223a952faa56761fa";

function assertOrReportCount(
  reader: SnapshotReader,
  field: keyof Omit<SnapshotCounts, "label">,
  observed: number,
): void {
  const snap = reader.snapshot ?? "";
  const known = KNOWN_SNAPSHOTS[snap];
  if (known) {
    expect(observed).toBe(known[field]);
    return;
  }
  const ref = KNOWN_SNAPSHOTS[R1_SNAPSHOT]!;
  expect(observed).toBeGreaterThan(0);
  console.error(
    `[pending-review] unknown snapshot ${snap.slice(0, 12)}: ${field}=${observed} (reference r1=${ref[field]}, delta=${observed - ref[field]})`,
  );
}

const dataDescribe = DB ? describe : describe.skip;
dataDescribe("snapshot reading (validated snapshot)", () => {
  beforeAll(() => {
    r = SnapshotReader.open(DB!);
  });
  afterAll(() => r?.close());

  test("all mission steps classified once; prerequisites resolve", () => {
    let count = 0;
    for (const id of r.missions()) {
      const m = r.mission(id);
      const steps = [...m.primary, ...m.extra];
      const ids = new Set(steps.map((s) => s.id));
      expect(ids.size).toBe(steps.length);
      expect(steps.every((s) => s.prev.every((p) => ids.has(p)))).toBe(true);
      count += steps.length;
    }
    assertOrReportCount(r, "missionSteps", count);
  });

  test("1.1 covers both arcs and rejects a cursor of another scope", () => {
    const t = timeline(r, "1.1", true);
    expect(t.rows).toHaveLength(111);
    expect([...new Set(t.rows.map((x) => x.mission))]).toEqual(MAIN_11);
    expect(new Set(t.rows.map((x) => x.quest)).size).toBe(111);
    expect(MAIN_11.map((id) => r.mission(id).type)).toEqual(Array(9).fill(0));
    expect(r.mission("c27m5").title).toBe("共饮一江水");
    const next = readThrough(r, "1.1").next!;
    expect(() => readThrough(r, "e7m1", next)).toThrow();
    expect(() => readThrough(r, "1.1", "old.2")).toThrow();
  });

  test("invitation and linked sub-mission radios", () => {
    const m = r.mission("sm2l9m1");
    expect(m.primary[1]!.desc).toContain("应提弗洛斯邀请");
    expect(m.primary[4]!.refs).toHaveLength(4);
    expect(m.primary[6]!.refs.map((x) => x.scene)).toEqual([
      "sm2l9m2",
      "sm2l9m3",
    ]);
    expect(
      r.mission("sm2l9m3").primary.flatMap((x) => x.refs.map((y) => y.scene)),
    ).toEqual(["radio_sm2l9m1_3", "radio_sm2l9m1_4", "radio_sm2l9m1_5"]);
    expect(
      r.db
        .query<
          { n: number },
          []
        >("select count(*) n from links where role='PlayRadio' and q<>''")
        .get()!.n,
    ).toBe(400);
  });

  test("SNS choices converge without reading both replies", () => {
    const id = "sns_sm2l9m1_1";
    expect(r.readChat(id, [1]).at).toBe(13);
    for (const i of [1, 2]) {
      const result = r.readChat(id, [1, i, 1, 1]);
      expect(result.status).toBe("end");
      const at = result.lines.map((l) => l.at);
      expect(at).toContain(13 + i);
      expect(at).not.toContain(16 - i);
      expect(at).toContain(16);
    }
    expect(() => r.readChat(id, [2])).toThrow();
  });

  test("every SNS node reachable, no dangling or looping links", () => {
    let total = 0;
    for (const { id } of r.db
      .query<{ id: string }, []>("select id from sns")
      .all()) {
      const { nodes, start } = r.chat(id);
      const seen = new Set<string>();
      const active = new Set<string>();
      const visit = (k: string): void => {
        if (active.has(k)) throw Error(`${id} loop`);
        if (seen.has(k)) return;
        active.add(k);
        seen.add(k);
        const node = nodes[k]!;
        if (!node.end) {
          for (const dest of node.choices.length
            ? node.choices.map((o) => o.to)
            : [node.next])
            visit(dest);
        }
        active.delete(k);
      };
      visit(start);
      expect(seen.size).toBe(Object.keys(nodes).length);
      total += seen.size;
    }
    assertOrReportCount(r, "snsNodes", total);
  });

  test("all languages share stable source keys, original captions recover", () => {
    const hits = search("应提弗洛斯邀请");
    expect(
      hits.rows.some((x) => x.origins.some((o) => o.scene === "sm2l9m1")),
    ).toBe(true);
    const cn = source("cutscene_e7m4_1");
    expect(cn).toHaveLength(6);
    for (const lang of ["JP", "EN", "TC", "KR"]) {
      expect(source("cutscene_e7m4_1", lang).map((x) => x.k)).toEqual(
        cn.map((x) => x.k),
      );
    }
    expect(source("remotecomm_c13m2_1").length).toBeGreaterThan(0);
    expect(source("dlg_e1m1_1").some((x) => x.kind === "summary")).toBe(true);
  });

  test("flags are not scenes; unresolved references remain visible", () => {
    const refs = timeline(r, "1.1", true).rows.flatMap((q) => q.refs);
    expect(
      refs.some(
        (l) =>
          l.scene === "cutscene_e7m3_1_start" && l.target === "script-flag",
      ),
    ).toBe(true);
    const m = r.mission("c13m2");
    expect(
      [...m.primary, ...m.extra]
        .flatMap((q) => q.refs)
        .some((l) => l.target === "unresolved"),
    ).toBe(true);
  });

  test("dialogue tree follows actual connections and handles UI split", () => {
    const scene = playback(r, "dlg_sm2l9m1_7");
    expect(scene.steps.flatMap((n) => n.lines)).toHaveLength(12);
    expect(scene.steps[4]!.options[0]!.body).toBeTruthy();
    expect(scene.status).toBe("fork");
    expect(scene.candidates.map((n) => n.id)).toEqual(["15", "16"]);
    expect(related("dlg_sm2l9m1_")).toHaveLength(40);
    expect(
      playback(r, "dlg_e7m3_2")
        .steps.flatMap((n) => n.lines)
        .slice(0, 3)
        .map((l) => l.src.slice(-3)),
    ).toEqual(["003", "016", "017"]);
  });

  test("shared records use their original ID, not a filename guess", () => {
    const scene = playback(r, "dlg_npc_0029_pograni_spaceshipgift");
    expect(
      scene.steps
        .flatMap((n) => n.lines)
        .some((x) => x.src === "DialogTextTable/sim_gift_pograni_give_01"),
    ).toBe(true);
  });

  test("every invitation dialogue has independent level or NPC evidence", () => {
    expect(related("dlg_sm2l9m1_").every((d) => evidence().has(d.id))).toBe(
      true,
    );
    const npc = evidence().get("dlg_sm2l9m1_24")![0]!;
    expect(npc.mission).toBe("sm2l9m3");
    expect(npc.pattern).toBe("npc");
    expect(timeline(r, "sm2l9m3").unplaced).toContain(npc.id);
    const t = timeline(r, "sm2l9m1");
    expect(t.rows.at(-1)!.refs).toHaveLength(0);
    expect(
      t.rows.at(-1)!.candidates.some((c) => c.id === "dlg_sm2l9m1_3"),
    ).toBe(true);
    expect(t.rows[4]!.refs.map((x) => x.scene)).toContain("dlg_sm2l9m1_3");
    expect(t.rows[6]!.candidates.some((x) => x.id === "dlg_sm2l9m1_8")).toBe(
      true,
    );
  });

  test("subquest coordinate candidates remain separate from radio actions", () => {
    const t = timeline(r, "sm2l9m3");
    for (let n = 0; n < 4; n++) {
      const row = t.rows[3 + 2 * n]!;
      expect(row.candidates.map((c) => c.id)).toContain(
        `dlg_sm2l9m1_${17 + n}`,
      );
      if (n < 3)
        expect(row.refs.map((x) => x.scene)).toContain(
          `radio_sm2l9m1_${3 + n}`,
        );
    }
  });

  test("1.1 timeline follows primary paths and retains unplaced source scenes", () => {
    const t = timeline(r, "1.1");
    expect(t.rows.map((x) => x.quest)).toEqual(
      MAIN_11.flatMap((id) => r.mission(id).path),
    );
    const all: string[] = [];
    let offset = 0;
    do {
      const p = timelinePage(r, "1.1", "unplaced", offset, 10);
      const rows = p.rows as Array<{ id: string }>;
      all.push(...rows.map((x) => x.id));
      offset = p.next ?? -1;
    } while (offset >= 0);
    expect(all).toEqual(t.unplaced);
    expect(new Set(all).size).toBe(all.length);
  });

  test("area and point matches retain their source and precision", () => {
    const area = timeline(r, "sm2l9m1").rows[1]!.candidates.find(
      (x) => x.id === "dlg_sm2l9m1_1",
    );
    expect(
      area!.anchors.some(
        (a) => a.q === "sm2l9m1_q#2" && a.tracking === "area:sm2l9m1_001",
      ),
    ).toBe(true);
    for (const refs of evidence().values()) {
      for (const ref of refs) {
        for (const a of ref.anchors) {
          if (ref.pattern === "npc") continue;
          expect(a.tracking).toBeTruthy();
          if (a.zone) {
            expect(ref.events).toContain(a.event);
            continue;
          }
          expect(a.error!).toBeLessThanOrEqual(0.00005);
        }
      }
    }
  });

  test("invitation sample paths cover every graph line and option", () => {
    let lines = 0;
    let options = 0;
    for (const { id, data } of r.db
      .query<
        { id: string; data: string },
        []
      >("select id,data from graph where id glob 'dlg_sm2l9m1_*'")
      .all()) {
      const nodes = (
        JSON.parse(data) as {
          nodes: Array<{ id: string; lines: string[]; options: string[] }>;
        }
      ).nodes;
      const steps = playback(r, id).steps;
      for (const n of nodes) {
        if (!n.lines.length && !n.options.length) continue;
        const step = steps.find((s) => s.id === n.id)!;
        expect(step.lines.map((l) => l.src)).toEqual(
          n.lines.map((k) => `DialogTextTable/${k}`),
        );
        expect(step.options.map((l) => l.src)).toEqual(
          n.options.map((k) => `DialogOptionTable/${k}`),
        );
        expect([...step.lines, ...step.options].every((l) => !!l.body)).toBe(
          true,
        );
        lines += n.lines.length;
        options += n.options.length;
      }
    }
    expect([lines, options]).toEqual([141, 12]);
  });

  test("same script, independent event paths and zone matches", () => {
    const a = eventPaths(r.levels(), "dlg_sm2l9m1_13")[0]!;
    const b = eventPaths(r.levels(), "dlg_sm2l9m1_14")[0]!;
    expect(a.ref.file).toBe(b.ref.file);
    expect(a.paths[0]!.actions.map((n) => n.id)).toEqual([12, 13, 14, 15, 16]);
    expect(b.paths[0]!.actions.map((n) => n.id)).toEqual([19, 20]);
    expect(a.paths[0]!.event.id).not.toBe(b.paths[0]!.event.id);
    expect(
      timeline(r, "sm2l9m1")
        .rows.flatMap((q) => q.candidates)
        .some((c) => c.id === "dlg_gm02m22_2"),
    ).toBe(false);
  });

  test("cinematic order, option timestamps and 2D text", () => {
    const result = playback(r, "dlg_e7m3_3");
    expect(result.gaps).toEqual([]);
    const clips = result.steps.filter((n) => n.cinematic);
    expect(clips.flatMap((n) => n.lines)).toHaveLength(29);
    expect(clips[0]!.lines[0]!.src).toEndWith("_013");
    expect(
      clips.filter((c) => c.options.length).map((c) => c.options[0]!.src),
    ).toEqual([
      "DialogOptionTable/option_dlg_e7m3_3_2_001",
      "DialogOptionTable/option_dlg_e7m3_3_1_001",
    ]);
    expect(
      clips.every(
        (c, i) =>
          c.start! <= c.end! && (!i || c.start! >= clips[i - 1]!.start!),
      ),
    ).toBe(true);
    expect(playback(r, "dlg_c37m2_19").steps[0]!.lines[0]!.src).toEndWith(
      "/dialog2dTitle",
    );
  });

  test("all installed languages, profile links and raw key coverage", () => {
    const languages = r.db
      .query<{ lang: string }, []>(
        "select distinct lang from words order by lang",
      )
      .all()
      .map((x) => x.lang);
    expect(languages).toHaveLength(14);
    for (const lang of languages) {
      const words = (
        r.db.query("select count(*) n from words where lang=?").get(lang) as {
          n: number;
        }
      ).n;
      assertOrReportCount(r, "wordsPerLang", words);
      expect(r.profile("chr_0034_typhoea", "voice", lang).rows).toHaveLength(
        81,
      );
    }
    const hits = search("提弗洛斯", "CN", 0, 20, "archive");
    expect(hits.rows.length).toBeGreaterThan(0);
    expect(
      hits.rows.every((x) => x.origins.some((o) => o.kind === "archive")),
    ).toBe(true);
    const linked = (
      r.db
        .query(
          "select count(*) n from words where lang='CN' and exists(select 1 from origin where origin.k=words.k)",
        )
        .get() as { n: number }
    ).n;
    assertOrReportCount(r, "cnLinkedWords", linked);
  });

  for (const [scope, num] of [
    ["1.1", 94],
    ["sm2l9m1", 40],
  ] as const) {
    test(`${scope} every source dialogue and option is recoverable across pages`, () => {
      const rows = pages(scope, 7);
      expect(rows).toEqual(pages(scope, 90));
      const ids = rows
        .filter((x) => x.kind === "scene" && String(x.id).startsWith("dlg_"))
        .map((x) => x.id);
      expect(new Set(ids).size).toBe(num);
      const keys = new Set(
        rows
          .filter((x) => x.kind === "line" || x.kind === "alternative")
          .map((x) => x.src as string),
      );
      const missing = ids
        .flatMap((id) => source(String(id)))
        .filter((x) => ["dlg", "option"].includes(x.kind) && !keys.has(x.src));
      expect(missing).toEqual([]);
      expect(rows.filter((x) => x.kind === "unmapped")).toEqual([]);
    });
  }

  test("cursor is bound to scope, branch, options and generation", () => {
    const id = "sm2l9m1";
    const next = readThrough(r, id).next!;
    expect(() =>
      readThrough(r, id, next, [{ id: "sns_sm2l9m1_1", picks: [1, 2, 1, 1] }]),
    ).toThrow();
    expect(() => readThrough(r, id, next, [], 32, true)).toThrow();
    expect(() => readThrough(r, "sm2l9m3", next)).toThrow();
    // A cursor minted on another generation is refused for that reason.
    const [, binding, offset] = next.split(".") as [string, string, string];
    const foreign = `000000000000.${binding}.${offset}`;
    expect(() => readThrough(r, id, foreign)).toThrow(/代际/);
    expect(() =>
      readThrough(r, id, `${next.split(".")[0]}.${"0".repeat(24)}.${offset}`),
    ).toThrow(/改变/);
    expect(() => readThrough(r, id, "not-a-cursor")).toThrow(/格式/);
    // Changing the limit never changes the reading; pages concatenate back.
    expect(pages(id, 7)).toEqual(pages(id, 90));
  });

  test("editorial ordering preserves paths and separates scripts from notes", () => {
    for (const id of ["sm2l9m1", "1.1"]) {
      const evidenceRows = pages(id, 60);
      const guide = pages(id, 50, true);
      const text = (rows: Array<Record<string, unknown>>) =>
        rows
          .filter((x) =>
            ["line", "alternative", "unmapped"].includes(String(x.kind)),
          )
          .map((x) => JSON.stringify([x.scene, x.src, x.at, x.body, x.label]))
          .sort();
      expect(text(guide)).toEqual(text(evidenceRows));
      expect(guide.filter((x) => x.kind === "quest")).toHaveLength(
        id === "1.1" ? 149 : 38,
      );
      expect(guide.some((x) => x.note)).toBe(true);
      expect(evidenceRows.some((x) => x.note)).toBe(false);
      if (id === "sm2l9m1") {
        const a = guide.findIndex((x) => x.id === "black_sm2l9m1_3");
        const b = guide.findIndex((x) => x.id === "dlg_sm2l9m1_7");
        expect(a).toBeGreaterThan(-1);
        expect(b).toBeGreaterThan(a);
        const script = guide[b]!.scriptAfter as Array<{ actions: number[] }>;
        expect(script[0]!.actions).toEqual([6, 7]);
      }
    }
  });

  test("a boolean reused as a string constant is still not a scene", () => {
    expect(evidence().has("radio_sm1l6m1_3_Done")).toBe(true);
    expect(
      pages("sm1l6m1", 60).some(
        (x) => x.kind === "scene" && x.id === "radio_sm1l6m1_3_Done",
      ),
    ).toBe(false);
  });
});
