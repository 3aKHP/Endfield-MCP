import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { route, type Graph } from "../../src/reading/dialog/route.js";
import { playback } from "../../src/reading/dialog/playback.js";
import { discover, resolveStory } from "../../src/reading/discover.js";
import { guideNote } from "../../src/reading/guide.js";
import {
  eventPaths,
  levelIndex,
  linearLinks,
  trace,
} from "../../src/reading/levels.js";
import { MAIN_11, hasMission } from "../../src/reading/missions.js";
import { profile } from "../../src/reading/origins.js";
import { withExtras, partialOrder } from "../../src/reading/order.js";
import { CursorError, readThrough } from "../../src/reading/story.js";
import { dialogue, otherReadings } from "../../src/reading/storyDialog.js";
import { CHILD_MISSIONS, sceneMatches } from "../../src/reading/scopes.js";
import {
  invitationScopes,
  mainScopes,
  namesMainScope,
} from "../../src/reading/scopeCatalog.js";
import { timeline, timelinePage } from "../../src/reading/timeline.js";
import { SnapshotReader } from "../../src/reading/reader.js";
import { searchWords, translationsOf } from "../../src/reading/words.js";
import { openPackage, tempDir } from "./helpers.js";
import { CATASTROPHIC_BODY, K, synthetic } from "./synthetic.js";

// Data-free tests of the reading rules over an invented snapshot.
const dir = tempDir("ef-synthetic-");
// Opened while the file loads, so suites may compute from it as they register.
const r: SnapshotReader = (await openPackage(dir, { mutate: synthetic }))
  .reader;
afterAll(() => {
  r.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("dialogue routing", () => {
  const node = (
    id: string,
    kind = "DialogTreeTextNode",
  ): Graph["nodes"][number] => ({ id, kind, lines: [], options: [] });
  const tree = (edges: [string, string][], ...kinds: string[]): Graph => ({
    nodes: ["s", "a", "b", "c", "x"].map((id, i) => node(id, kinds[i])),
    edges,
  });
  const T = "DialogTreeTextNode";

  test("several entries are a fork; isolated nodes are listed, not walked", () => {
    const walk = route(
      tree([
        ["a", "s"],
        ["c", "b"],
      ]),
    );
    expect(walk.status).toBe("fork");
    expect(walk.candidates).toEqual(["a", "c"]);
    expect(walk.steps).toEqual([]);
    expect(walk.detached).toEqual(["x"]);
  });

  test("the named entry is walked and auxiliary nodes stay references", () => {
    // b is a camera node: it supports a, but is not a step of its own.
    const graph = tree(
      [
        ["a", "b"],
        ["c", "s"],
      ],
      T,
      T,
      "DialogTreeExCameraNode",
    );
    const walk = route(graph, ["a"]);
    expect(walk.status).toBe("leaf");
    expect(walk.steps.map((s) => s.id)).toEqual(["a"]);
    expect(walk.steps[0]!.auxiliary).toEqual(["b"]);
    expect(walk.unvisited).toEqual(["s", "c", "x"]);
    expect(route(graph, ["c"]).steps.map((s) => s.id)).toEqual(["c", "s"]);
    expect(() => route(graph, ["zzz"])).toThrow("不在候选");
    expect(() => route(graph, ["a", "c"])).toThrow("多余");
    expect(route({ nodes: [node("a")], edges: [] }).status).toBe("no-entry");
  });

  test("cycles are reported instead of walked forever", () => {
    expect(
      route(
        tree([
          ["s", "a"],
          ["a", "b"],
          ["b", "a"],
        ]),
      ).status,
    ).toBe("cycle");
    expect(
      route(
        tree([
          ["s", "a"],
          ["a", "b"],
          ["b", "b"],
        ]),
      ).status,
    ).toBe("cycle");
    expect(() => route(tree([["a", "zz"]]))).toThrow("不存在的节点");
    expect(() => route({ nodes: [node("a"), node("a")], edges: [] })).toThrow(
      "节点 ID 重复",
    );
  });
});

describe("playback", () => {
  const bodies = (id: string, via?: string[], lang?: string) =>
    playback(r, id, via, lang).steps.map((s) => [
      s.id,
      s.lines.map((l) => [l.body, l.missing ?? null]),
    ]);

  test("a fork stops after what was read and names both successors", () => {
    const result = playback(r, "dlg_tmain1_1");
    expect(result.status).toBe("fork");
    expect(bodies("dlg_tmain1_1")).toEqual([
      ["n1", [["合成台词一：欢迎来到测试谷地", null]]],
    ]);
    expect(result.candidates.map((n) => n.id)).toEqual(["n2", "n3"]);
    expect(bodies("dlg_tmain1_1", ["n3"])).toEqual([
      ["n1", [["合成台词一：欢迎来到测试谷地", null]]],
      ["n3", [["合成台词三", null]]],
    ]);
    expect(playback(r, "dlg_tmain1_1", ["n3"]).steps[0]!.options[0]!.body).toBe(
      "合成选项甲",
    );
  });

  test("the only entry with timed lines is preferred and the other named", () => {
    const result = dialogue(r, "dlg_pref_1");
    expect(result.preferred).toEqual({ via: ["p2"], alternatives: ["p3"] });
    expect(result.via).toEqual(["p2"]);
    expect(result.status).toBe("leaf");
    expect(result.lines.map((l) => [l.src, l.body])).toEqual([
      ["DialogTextTable/dlg_cine_1_1", "合成演出台词"],
      ["DialogOptionTable/option_dlg_cine_1_1_001", "合成演出选项"],
    ]);
    const played = playback(r, "dlg_pref_1", ["p2"]);
    expect(played.gaps).toEqual([]);
    expect(
      played.steps.map((s) => [
        s.cinematic,
        s.auxiliary,
        s.lines[0]?.body,
        s.options[0]?.body,
        s.start,
        s.track,
      ]),
    ).toEqual([
      [
        "tl_cine",
        ["end"],
        "合成演出台词",
        undefined,
        0,
        "fixture/t_cine_Actor.playable",
      ],
      [
        "tl_cine",
        ["end"],
        undefined,
        "合成演出选项",
        2,
        "fixture/t_cine_Actor.playable",
      ],
    ]);
    expect(bodies("dlg_pref_1", ["p3"])).toEqual([
      ["p3", [["合成台词三", null]]],
    ]);
  });

  test("a line is distinguished from missing text and from an untranslated one", () => {
    // JP has the first line as an empty entry and no entry for the third.
    expect(bodies("dlg_tmain1_1", ["n3"], "JP")).toEqual([
      ["n1", [["", null]]],
      ["n3", [[null, null]]],
    ]);
    expect(bodies("dlg_tmain1_1", ["n3"], "EN")[1]).toEqual([
      "n3",
      [["Synthetic line three", null]],
    ]);
    // No source record at all: the record id is reported as missing.
    expect(bodies("dlg_tmain1_3")).toEqual([
      ["n1", [[null, "dlg_tmain1_3_1"]]],
    ]);
    expect(playback(r, "dlg_tmain1_3").steps[0]!.options[0]).toBeUndefined();
  });

  test("a missing actor track keeps the node and reports a gap", () => {
    const bare = {
      db: r.db,
      records: r.records.bind(r),
      textIndex: r.textIndex.bind(r),
      track: () => undefined,
    };
    const missing = playback(bare, "dlg_cine_1");
    expect(missing.gaps).toEqual(["tl_cine"]);
    expect(missing.steps.map((s) => s.lines.length)).toEqual([0]);
    expect(bodies("dlg_cine_1")).toEqual([
      ["n1", [["合成演出台词", null]]],
      ["n1", []],
    ]);
    expect(() => playback(r, "dlg_absent")).toThrow("无可用对话图");
  });
});

describe("level evidence", () => {
  const SCRIPT = "Data/Json/LevelScriptData/t_level.byte";
  const flow = levelIndex(JSON.parse(r.resource("levels")), r.snapshot);

  test("reachability, event paths and single-chain links", () => {
    expect([...trace(flow.flows[SCRIPT]!.nodes, 1)]).toEqual([1, 2, 3]);
    expect(trace(flow.flows[SCRIPT]!.nodes, -1).size).toBe(0);
    expect(() => trace([{ id: 1, next: 9, branches: [] }], 1)).toThrow(
      "缺少动作 9",
    );
    const paths = eventPaths(flow, "dlg_tmain1_2")[0]!;
    expect(paths.ref.action).toBe(2);
    expect(paths.paths[0]!.event.id).toBe(7);
    expect(paths.paths[0]!.actions.map((n) => n.id)).toEqual([1, 2]);
    expect(linearLinks(flow, ["dlg_tmain1_2", "dlg_tmain1_1"])).toEqual([
      {
        from: "dlg_tmain1_2",
        to: "dlg_tmain1_1",
        event: 7,
        file: SCRIPT,
        actions: [2, 3],
      },
    ]);
    // Not backwards, not across scenes that are absent, not for unknown scenes.
    // The same pair yields the same single link, whichever order it is asked in.
    expect(linearLinks(flow, ["dlg_tmain1_1", "dlg_tmain1_2"])).toEqual(
      linearLinks(flow, ["dlg_tmain1_2", "dlg_tmain1_1"]),
    );
    expect(linearLinks(flow, ["dlg_tmain1_2", "dlg_tmain1_1"])[0]!.from).toBe(
      "dlg_tmain1_2",
    );
    expect(linearLinks(flow, ["dlg_tmain1_2"])).toEqual([]);
    expect(eventPaths(flow, "dlg_unknown")).toEqual([]);
    expect(flow.byScene.get("cutscene_tmain1_flag")).toHaveLength(1);
  });

  test("a level index of another generation or without flows is refused", () => {
    expect(() =>
      levelIndex(
        { snapshot: "0".repeat(64), evidence: [], flows: {} },
        r.snapshot,
      ),
    ).toThrow("不一致");
    expect(() => levelIndex({ snapshot: r.snapshot }, r.snapshot)).toThrow(
      "缺少",
    );
  });
});

describe("ordering helpers", () => {
  const step = (id: string, prev: string[] = []) => ({ id, prev });

  test("off-path steps follow their last known predecessor; cycles stay listed", () => {
    const rows = withExtras(
      [step("a"), step("b", ["a"])],
      [step("z", ["y"]), step("c", ["b"]), step("y", ["z"])],
    );
    expect(rows.map((x) => x.id)).toEqual(["a", "b", "c", "z", "y"]);
    expect(rows[2]).toMatchObject({ offPath: true });
    expect(rows.slice(3).every((x) => x.unresolvedOrder)).toBe(true);
    expect(rows.slice(0, 2).some((x) => x.offPath)).toBe(false);
  });

  test("topological order is stable and gives up on conflicts", () => {
    const items = [step("a"), step("b"), step("c")];
    expect(partialOrder(items, [["c", "a"]]).map((x) => x.id)).toEqual([
      "b",
      "c",
      "a",
    ]);
    expect(
      partialOrder(items, [
        ["a", "b"],
        ["b", "a"],
      ]),
    ).toBe(items);
  });
});

describe("reviewed scopes and notes", () => {
  test("a sub-mission's scenes count as its parent's, not the other way round", () => {
    expect([...CHILD_MISSIONS.keys()]).toContain("sm2l9m1_q#13");
    expect(sceneMatches("dlg_sm2l9m1_1", "sm2l9m2")).toBe(true);
    expect(sceneMatches("dlg_sm2l9m2_1", "sm2l9m1")).toBe(false);
    expect(sceneMatches("radio_sm2l9m1_3", "sm2l9m1")).toBe(true);
    expect(sceneMatches("dlg_e7m1_9", "sm2l9m1")).toBe(false);
  });

  test("curated notes exist only for the audited scenes and carry a reason", () => {
    expect(guideNote("black_sm2l9m1_1")).toMatchObject({
      quest: "sm2l9m1_q#3",
      reason: expect.stringContaining("石碑"),
    });
    expect(guideNote("dlg_e7m1_9")).toMatchObject({ quest: "e7m1_q#1" });
    // A sub-mission's note is filed under the scene name of its parent.
    expect(guideNote("dlg_e7m1_6")).toMatchObject({ quest: "e7m1d5_q#7" });
    expect(guideNote("dlg_e7m1d5_6")).toBeUndefined();
    expect(guideNote("dlg_unknown_1")).toBeUndefined();
  });

  test("the verified 1.1 scope is downgraded when its checks fail on the data", () => {
    expect(MAIN_11).toHaveLength(9);
    const main = mainScopes(r).find((e) => e.id === "1.1")!;
    expect(main.status).toBe("candidate");
    expect(main.checks.some((c) => !c.ok)).toBe(true);
    expect(main.evidence.join("")).toMatch(/未通过核对项/);
    expect(namesMainScope("1.1主线讲了什么", "1.1")).toBe(true);
    expect(namesMainScope("1.1 主线", "1.1")).toBe(true);
    expect(namesMainScope("1.1", "1.1")).toBe(true);
    expect(namesMainScope("11.1", "1.1")).toBe(false);
    expect(namesMainScope("v1.1.2", "1.1")).toBe(false);
    expect(namesMainScope("1.2主线", "1.1")).toBe(false);
  });
});

describe("finding stories", () => {
  const who = { id: "chr_0000_fixture", name: "合成干员" };

  test("words become missions by identity, title, step wording or invitation wording", () => {
    expect(discover(r, "合成主线").map((d) => d.id)).toEqual(["tmain1"]);
    expect(discover(r, "合成主线一")[0]!.open).toEqual({
      tool: "ef_story",
      arguments: { kind: "mission", target: "tmain1" },
    });
    expect(discover(r, "合成台词二").map((d) => d.id)).toEqual(["tmain1"]);
    expect(discover(r, "tchar1")[0]).toMatchObject({
      kind: "mission",
      missions: ["tchar1"],
    });
    // The curated scope is not offered while its missions are absent.
    expect(discover(r, "1.1主线")).toEqual([]);
    expect(discover(r, "合成干员的邀约")[0]).toMatchObject({
      kind: "invitation",
      missions: ["tchar1"],
      steps: ["tchar1_q#1"],
    });
    expect(discover(r, "毫无关系的话")).toEqual([]);
    expect(discover(r, "路人甲的邀约")).toEqual([]);
  });

  test("one resolver serves story and timeline, and returns choices when unsure", () => {
    expect(resolveStory(r, "mission", "tmain1", null).scopes).toEqual([
      "tmain1",
    ]);
    expect(resolveStory(r, "mission", "合成主线一", null).scopes).toEqual([
      "tmain1",
    ]);
    expect(resolveStory(r, "invitation", "合成干员", who).scopes).toEqual([
      "tchar1",
    ]);
    expect(resolveStory(r, "invitation", "合成干员", null).message).toMatch(
      /未找到干员/,
    );
    const main = resolveStory(r, "main", "9.9", null);
    expect(main.scopes).toEqual([]);
    expect(main.candidates[0]).toMatchObject({ id: "1.1", kind: "main" });
    expect(main.message).toMatch(/9\.9/);
    const missing = resolveStory(r, "mission", "不存在", null);
    expect(missing.scopes).toEqual([]);
    expect(missing.message).toMatch(/不存在/);
    expect(hasMission(r.db, "tmain1")).toBe(true);
    expect(hasMission(r.db, "tmain1_q#1")).toBe(false);
  });

  test("invitation scopes separate character stories from missing ones", () => {
    expect(
      invitationScopes(r, who).map((e) => [e.status, e.evidence[0]]),
    ).toEqual([["candidate", expect.stringContaining("角色字段")]]);
    expect(
      invitationScopes(r, { id: "chr_x", name: "无故事者" })[0],
    ).toMatchObject({ status: "missing", missions: [] });
    const verified = invitationScopes(r, null);
    expect(verified.map((e) => e.id)).toEqual(["提弗洛斯"]);
    // Curated, but its mission is absent here: reported as a candidate.
    expect(verified[0]!.status).toBe("candidate");
    expect(verified[0]!.checks.map((c) => c.ok)).toEqual([false, false]);
  });

  test("repeated discovery answers the same once the actor list is cached", () => {
    const first = discover(r, "合成干员的邀约");
    expect(first[0]).toMatchObject({ kind: "invitation", missions: ["tchar1"] });
    expect(discover(r, "合成干员的邀约")).toEqual(first);
    expect(discover(r, "路人甲的邀约")).toEqual([]);
    expect(discover(r, "路人甲的邀约")).toEqual([]);
  });
});

describe("timeline", () => {
  test("steps keep direct references apart from leads and unplaced scenes", () => {
    const t = timeline(r, "tmain1");
    expect(t.rows.map((x) => x.quest)).toEqual([
      "tmain1_q#1",
      "tmain1_q#2",
      "tmain1_q#3",
    ]);
    expect(t.rows[0]!.refs.map((x) => [x.scene, x.target])).toEqual([
      ["dlg_tmain1_1", "records"],
      ["cutscene_tmain1_flag", "script-flag"],
    ]);
    expect(t.rows[1]!.refs.map((x) => [x.scene, x.target])).toEqual([
      ["sns_tmain1_1", "records"],
      ["tsub", "mission"],
    ]);
    expect(t.rows[2]!.candidates.map((c) => c.id)).toEqual(["dlg_tmain1_2"]);
    expect(t.rows[0]!.candidates).toEqual([]);
    // By name the caption and the source-less tree belong to the mission.
    expect(t.unplaced).toEqual(["cutscene_tmain1_9", "dlg_tmain1_3"]);
  });

  test("extra steps are listed after their predecessor and flagged off path", () => {
    const rows = timeline(r, "tmain1", true).rows;
    expect(rows.map((x) => [x.quest, x.offPath ?? false])).toEqual([
      ["tmain1_q#1", false],
      ["tmain1_q#2", false],
      ["tmain1_q#3", false],
      ["tmain1_q#9", true],
    ]);
  });

  test("pages list every unplaced scene once and say how to open each", () => {
    const page = timelinePage(r, "tmain1", "primary", 0, 2);
    expect(page.rows[0]!.scenes.map((s) => [s.id, s.open])).toEqual([
      [
        "dlg_tmain1_1",
        {
          tool: "ef_story",
          arguments: { kind: "scene", target: "dlg_tmain1_1", lang: "CN" },
        },
      ],
    ]);
    expect(page.rows[1]!.scenes[0]!.open).toEqual({
      tool: "ef_story",
      arguments: { kind: "chat", target: "sns_tmain1_1" },
    });
    const all: string[] = [];
    let offset = 0;
    for (;;) {
      const p = timelinePage(r, "tmain1", "unplaced", offset, 1);
      all.push(...(p.rows as Array<{ id: string }>).map((x) => x.id));
      if (p.next === null) break;
      offset = p.next;
    }
    expect(all).toEqual(timeline(r, "tmain1").unplaced);
    expect(() => timelinePage(r, "tmain1", "primary", -1)).toThrow("分页");
    expect(() => timelinePage(r, "tmain1", "primary", 0, 101)).toThrow("分页");
  });

  test("pages answer from the memoized timeline and keep the variants apart", () => {
    // The off-path variant of this scope was built above; paging without it
    // must not inherit its rows, and repeat calls must stay identical.
    const page = timelinePage(r, "tmain1", "primary", 0, 50);
    expect((page.rows as Array<{ quest: string }>).map((x) => x.quest)).toEqual([
      "tmain1_q#1",
      "tmain1_q#2",
      "tmain1_q#3",
    ]);
    expect(page).toEqual(timelinePage(r, "tmain1", "primary", 0, 50));
    expect(timeline(r, "tmain1", true).rows).toHaveLength(4);
    expect(
      (timelinePage(r, "tmain1", "primary", 0, 50).rows as unknown[]).length,
    ).toBe(3);
  });
});

describe("continuous reading", () => {
  const all = (scope: string, size: number, appendix = true, guide = false) => {
    const rows: Array<Record<string, any>> = [];
    let cursor = "";
    for (;;) {
      const page = readThrough(r, scope, cursor, [], size, appendix, guide);
      if (page.offset !== rows.length) throw Error("page gap");
      rows.push(...page.rows);
      if (!page.next) return { rows, page };
      cursor = page.next;
    }
  };
  const kinds = (rows: Array<Record<string, any>>) =>
    rows.map((x) => `${x.kind}:${x.id ?? x.src}`);
  const scene = (rows: Array<Record<string, any>>, id: string) =>
    rows.find((x) => x.kind === "scene" && x.id === id);

  test("steps, direct scenes, leads and other branches each keep their place", () => {
    const { rows, page } = all("tmain1", 2);
    expect(kinds(rows)).toEqual([
      "quest:tmain1_q#1",
      "scene:dlg_tmain1_1",
      "line:DialogTextTable/dlg_tmain1_1_1",
      "line:DialogOptionTable/option_dlg_tmain1_1_1_001",
      "quest:tmain1_q#2",
      "scene:sns_tmain1_1",
      "line:SNSDialogTable/sns_tmain1_1/1",
      "quest:tmain1_q#3",
      "scene:dlg_tmain1_2",
      "line:DialogTextTable/dlg_tmain1_2_1",
      "quest:tmain1_q#9",
      "scene:cutscene_tmain1_9",
      "line:TextTable/cutscene_tmain1_9_1",
      "scene:dlg_tmain1_3",
      "line:DialogTextTable/dlg_tmain1_3_1",
      "alternative:DialogTextTable/dlg_tmain1_1_2",
      "alternative:DialogTextTable/dlg_tmain1_1_3",
      "alternative:SNSDialogOptionTable/c1",
      "alternative:SNSDialogTable/sns_tmain1_1/3",
      "alternative:SNSDialogTable/sns_tmain1_1/5",
      "alternative:SNSDialogOptionTable/c2",
      "alternative:SNSDialogTable/sns_tmain1_1/4",
    ]);
    expect(page.steps).toBe(4);
    expect(page.counts).toEqual({
      direct: 2,
      candidate: 1,
      ambiguous: 0,
      unplaced: 2,
    });
    expect(scene(rows, "dlg_tmain1_1")).toMatchObject({
      section: "direct",
      status: "fork",
      choices: ["n2", "n3"],
    });
    expect(scene(rows, "dlg_tmain1_2")).toMatchObject({
      section: "candidate",
      status: "leaf",
    });
    expect(scene(rows, "dlg_tmain1_3")).toMatchObject({
      section: "unplaced",
      status: "leaf",
    });
    expect(scene(rows, "cutscene_tmain1_9")).toMatchObject({
      section: "unplaced",
      status: "records",
    });
    expect(rows[2]).toMatchObject({ group: "tmain1_q#1", section: "direct" });
    expect(rows[9]).toMatchObject({
      group: "tmain1_q#3",
      section: "candidate",
    });
    // Each line says which reading it belongs to and what reaches it.
    expect(
      rows
        .filter((x) => x.kind === "alternative")
        .map((x) => [x.src, x.via, x.picks]),
    ).toEqual([
      ["DialogTextTable/dlg_tmain1_1_2", ["n2"], undefined],
      ["DialogTextTable/dlg_tmain1_1_3", ["n3"], undefined],
      ["SNSDialogOptionTable/c1", undefined, [1]],
      ["SNSDialogTable/sns_tmain1_1/3", undefined, [1]],
      ["SNSDialogTable/sns_tmain1_1/5", undefined, [1]],
      ["SNSDialogOptionTable/c2", undefined, [2]],
      ["SNSDialogTable/sns_tmain1_1/4", undefined, [2]],
    ]);
    // Scenes left at a fork or a choice, and the one with a missing line, are listed for review.
    expect(page.review).toEqual([
      "dlg_tmain1_1",
      "sns_tmain1_1",
      "dlg_tmain1_3",
    ]);
    expect(rows.filter((x) => x.kind === "unmapped")).toEqual([]);
    expect(
      all("tmain1", 2, false).rows.filter((x) => x.kind === "alternative"),
    ).toEqual([]);
  });

  test("page size changes where pages break, never what is read", () => {
    expect(all("tmain1", 1).rows).toEqual(all("tmain1", 50).rows);
    expect(() => readThrough(r, "tmain1", "", [], 0)).toThrow("页长");
    expect(() => readThrough(r, "tmain1", "", [], 101)).toThrow("页长");
    expect(() => readThrough(r, "tmissing")).toThrow("未收录任务");
  });

  test("a chosen path is followed and only scenes of the scope accept one", () => {
    const chosen = readThrough(
      r,
      "tmain1",
      "",
      [{ id: "dlg_tmain1_1", via: ["n3"] }],
      50,
    );
    expect(scene(chosen.rows, "dlg_tmain1_1")).toMatchObject({
      via: ["n3"],
      status: "leaf",
    });
    expect(
      chosen.rows
        .filter((x) => x.kind === "line" && x.scene === "dlg_tmain1_1")
        .map((x) => x.src),
    ).toEqual([
      "DialogTextTable/dlg_tmain1_1_1",
      "DialogOptionTable/option_dlg_tmain1_1_1_001",
      "DialogTextTable/dlg_tmain1_1_3",
    ]);
    const thread = readThrough(
      r,
      "tmain1",
      "",
      [{ id: "sns_tmain1_1", picks: [2] }],
      50,
    );
    expect(scene(thread.rows, "sns_tmain1_1")).toMatchObject({
      picks: [2],
      status: "end",
    });
    expect(
      thread.rows
        .filter((x) => x.kind === "line" && x.scene === "sns_tmain1_1")
        .map((x) => x.src),
    ).toEqual([
      "SNSDialogTable/sns_tmain1_1/1",
      "SNSDialogOptionTable/c2",
      "SNSDialogTable/sns_tmain1_1/4",
      "SNSDialogTable/sns_tmain1_1/5",
    ]);
    const refused = (run: () => unknown, pattern: RegExp) => {
      try {
        run();
      } catch (err) {
        return expect((err as Error).message).toMatch(pattern);
      }
      throw Error("expected a refusal");
    };
    refused(
      () =>
        readThrough(r, "tmain1", "", [{ id: "cutscene_tmain1_9", picks: [1] }]),
      /没有可选路径/,
    );
    refused(
      () => readThrough(r, "tmain1", "", [{ id: "sns_tmain1_1", via: ["x"] }]),
      /picks/,
    );
    refused(
      () => readThrough(r, "tmain1", "", [{ id: "dlg_tmain1_1", picks: [1] }]),
      /via/,
    );
    refused(
      () =>
        readThrough(r, "tmain1", "", [{ id: "cutscene_missing", picks: [1] }]),
      /不在当前范围/,
    );
    refused(
      () =>
        readThrough(r, "tmain1", "", [
          { id: "sns_tmain1_1", picks: [1] },
          { id: "sns_tmain1_1", picks: [2] },
        ]),
      /一条路径/,
    );
    refused(() => r.readChat("sns_tmain1_1", [2, 1]), /多余选项/);
    refused(() => r.readChat("sns_tmain1_1", [3]), /选项越界/);
  });

  test("a cursor is refused with the reason it no longer applies", () => {
    const base = readThrough(r, "tmain1", "", [], 2, true);
    const [generation, binding, offset] = base.next!.split(".") as [
      string,
      string,
      string,
    ];
    expect(base.next).toMatch(/^[a-f0-9]{12}\.[a-f0-9]{24}\.\d+$/);
    // Every continuation repeats the options of the first page.
    expect(readThrough(r, "tmain1", base.next!, [], 2, true).offset).toBe(
      base.rows.length,
    );
    const refusal = (run: () => unknown): CursorError["reason"] => {
      try {
        run();
      } catch (err) {
        expect(err).toBeInstanceOf(CursorError);
        return (err as CursorError).reason;
      }
      throw Error("expected a refusal");
    };
    expect(refusal(() => readThrough(r, "tchar1", base.next))).toBe("binding");
    expect(
      refusal(() => readThrough(r, "tmain1", base.next, [], 32, false)),
    ).toBe("binding");
    expect(
      refusal(() =>
        readThrough(
          r,
          "tmain1",
          base.next,
          [{ id: "sns_tmain1_1", picks: [1] }],
          32,
          true,
        ),
      ),
    ).toBe("binding");
    expect(
      refusal(() =>
        readThrough(r, "tmain1", `000000000000.${binding}.${offset}`),
      ),
    ).toBe("generation");
    expect(
      refusal(() =>
        readThrough(r, "tmain1", `${generation}.${binding}.99999`, [], 2, true),
      ),
    ).toBe("position");
    expect(refusal(() => readThrough(r, "tmain1", "not-a-cursor"))).toBe(
      "format",
    );
    expect(
      refusal(() => readThrough(r, "tmain1", `${generation}.${binding}`)),
    ).toBe("format");
    // What is bound is the reading itself: another page size, or an option
    // that changes nothing here, still continues the same reading.
    expect(readThrough(r, "tmain1", base.next!, [], 1, true).offset).toBe(
      base.rows.length,
    );
    expect(readThrough(r, "tmain1", base.next!, [], 2, true, true).offset).toBe(
      base.rows.length,
    );
  });

  test("other paths of a scene are read once each, with a witness path", () => {
    const defaultPath = dialogue(r, "sns_tmain1_1").lines;
    expect(
      otherReadings(r, "sns_tmain1_1", defaultPath).map((x) => [
        x.src,
        x.picks,
      ]),
    ).toEqual([
      ["SNSDialogOptionTable/c1", [1]],
      ["SNSDialogTable/sns_tmain1_1/3", [1]],
      ["SNSDialogTable/sns_tmain1_1/5", [1]],
      ["SNSDialogOptionTable/c2", [2]],
      ["SNSDialogTable/sns_tmain1_1/4", [2]],
    ]);
    const primary = playback(r, "dlg_tmain1_1", ["n2"]).steps.flatMap((n) =>
      [...n.lines, ...n.options].map((l) => ({ src: l.src, at: n.id })),
    );
    expect(
      otherReadings(r, "dlg_tmain1_1", primary).map((x) => [x.src, x.via]),
    ).toEqual([["DialogTextTable/dlg_tmain1_1_3", ["n3"]]]);
    // Only trees and threads have other paths; the assembler never asks for others.
    expect(() => otherReadings(r, "cutscene_tmain1_9", [])).toThrow(
      /没有可选路径/,
    );
  });
});

describe("text and sources", () => {
  const q = (
    query: string,
    extra: Partial<Parameters<typeof searchWords>[1]> = {},
  ) => searchWords(r.db, { query, lang: "CN", offset: 0, limit: 20, ...extra });

  test("search narrows by domain and speaker and keeps references apart", () => {
    expect(q("合成台词").rows.map((x) => x.k)).toEqual([
      K.line1,
      K.line2,
      K.line3,
    ]);
    expect(q("合成台词", { kind: "option" }).rows).toEqual([]);
    expect(q("合成", { kind: "voice" }).rows.map((x) => x.k)).toEqual([
      K.voiceText,
      K.voiceTitle,
    ]);
    expect(q("合成台词", { speaker: "测试员" }).rows.map((x) => x.k)).toEqual([
      K.line3,
    ]);
    // References belong to the key, not to the body: two keys with one body keep their own.
    expect(
      q("合成干员").rows.map((x) => [x.k, x.origins.map((o) => o.kind)]),
    ).toEqual([
      [K.nameId, []],
      [K.charDesc, ["mission"]],
      [K.charName, ["table"]],
    ]);
    expect(q("合成档案标题").rows[0]!.origins[0]).toMatchObject({
      kind: "archive",
      scene: "archive/chr_0000_fixture",
      actor: "合成干员",
    });
    const first = q("合成", { limit: 5 });
    expect(first.next).toBe(5);
    const second = searchWords(r.db, {
      query: "合成",
      lang: "CN",
      offset: first.next!,
      limit: 5,
    });
    expect(second.rows.every((x) => !first.rows.some((y) => y.k === x.k))).toBe(
      true,
    );
    expect(q("合成未关联键").rows[0]!.origins).toEqual([]);
    expect(q("无此文字").rows).toEqual([]);
    expect(() => q("  ")).toThrow("分页参数");
    expect(() => q("x", { offset: -1 })).toThrow();
    expect(() => q("x", { limit: 101 })).toThrow();
  });

  test("a missing translation is distinguishable from missing text", () => {
    expect(translationsOf(r.db, K.untranslated)).toEqual({
      CN: "合成英文缺译",
    });
    expect(translationsOf(r.db, K.line3)).toEqual({
      CN: "合成台词三",
      EN: "Synthetic line three",
    });
    expect(translationsOf(r.db, "nope")).toEqual({});
    expect(
      searchWords(r.db, {
        query: "Synthetic",
        lang: "EN",
        offset: 0,
        limit: 5,
      }).rows.map((x) => x.k),
    ).toEqual([K.line1, K.line3, K.slow]);
    expect(CATASTROPHIC_BODY).toMatch(/^a{150000}$/);
  });

  test("the text index cache keeps a bounded number of languages", () => {
    // A reader of its own over the already-installed fixture, so the cache
    // starts empty: earlier tests have already warmed the shared reader's.
    // Opening and building stay well inside this explicit timeout even
    // when many suites run in parallel; Bun's default is a tight 5 s.
    const cached = SnapshotReader.open(r.path);
    try {
      const line = "DialogTextTable/dlg_tmain1_1_1";
      const cn = cached.textIndex("CN");
      const en = cached.textIndex("EN");
      expect(cached.textIndex("CN")).toBe(cn);
      // Filling past the cap evicts the least recently used entry (EN,
      // not the older-but-refreshed CN): an LRU, not a FIFO.
      cached.textIndex("JP");
      expect(cached.textIndex("CN")).toBe(cn);
      const rebuilt = cached.textIndex("EN");
      expect(rebuilt).not.toBe(en);
      expect(rebuilt.get(line)).toEqual(en.get(line));
    } finally {
      cached.close();
    }
  }, 30_000);

  test("source records of a scene keep table order and the requested language", () => {
    expect(r.records("cutscene_tmain1_9").map((x) => [x.src, x.body])).toEqual([
      ["TextTable/cutscene_tmain1_9_1", "合成过场字幕"],
    ]);
    // Dialogue lines before options, then by position and source.
    expect(r.records("dlg_tmain1_1", "EN").map((x) => [x.src, x.body])).toEqual(
      [
        ["DialogTextTable/dlg_tmain1_1_1", "Synthetic line one"],
        ["DialogTextTable/dlg_tmain1_1_2", null],
        ["DialogTextTable/dlg_tmain1_1_3", "Synthetic line three"],
        ["DialogOptionTable/option_dlg_tmain1_1_1_001", null],
      ],
    );
    expect(r.records("dlg_absent")).toEqual([]);
    expect(r.isScriptFlagOnly("cutscene_tmain1_flag")).toBe(true);
    expect(r.isScriptFlagOnly("cutscene_tmain1_9")).toBe(false);
  });

  test("profiles pair titles with text and resolve a display name to its id", () => {
    const voice = profile(r.db, "合成干员", "voice");
    expect(voice).toMatchObject({
      matched: ["chr_0000_fixture"],
      rows: [
        {
          position: 1,
          title: {
            src: "CharacterTable/chr_0000_fixture/profileVoice/0/voiceTitle",
          },
          text: { body: "合成语音台词" },
        },
      ],
    });
    expect(
      profile(r.db, "chr_0000_fixture", "archive").rows[0]!.title!.body,
    ).toBe("合成档案标题");
    expect(profile(r.db, "无此角色", "voice")).toEqual({
      matched: [],
      rows: [],
    });
    // Interleaved keys leave the memoized profile of each unchanged.
    expect(profile(r.db, "合成干员", "voice")).toEqual(voice);
  });
});
