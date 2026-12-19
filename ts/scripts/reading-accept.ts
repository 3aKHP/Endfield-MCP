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

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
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
    wiki: { category: string; group: string; entry: string } | null;
  };
}

export interface Comparison {
  failures: string[];
  notes: string[];
}

const grew = (label: string, base: number, now: number): string =>
  `${label} ${base} → ${now} (${now > base ? "grew" : "changed"})`;

/**
 * Compare an observed summary with the baseline. Fatal when a whole category
 * is empty, the tool list changed, or a key identifier moved; everything
 * else — growth, small count changes, a different package — is a note.
 */
export function compareBaseline(base: Baseline, now: Baseline): Comparison {
  const failures: string[] = [];
  const notes: string[] = [];
  const differ = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) !== JSON.stringify(b);

  if (differ(base.tools, now.tools)) failures.push("the tool list changed");

  for (const [scope, entry] of Object.entries(base.catalog)) {
    const seen = now.catalog[scope];
    if (!seen) failures.push(`catalog scope ${scope} disappeared`);
    else if (entry.total > 0 && seen.total === 0)
      failures.push(`catalog scope ${scope} is empty`);
    else if (seen.total !== entry.total)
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
    failures.push(`main scope moved: ${q.scope} → ${n.scope}`);
  if (differ(q.missions, n.missions))
    failures.push("the main scope mission order changed");
  if (base.questions.invitation.scope !== now.questions.invitation.scope)
    failures.push(
      `invitation scope moved: ${base.questions.invitation.scope} → ${now.questions.invitation.scope}`,
    );
  if (q.target !== n.target)
    notes.push(`main question target ${q.target} → ${n.target}`);

  const counts: Array<[string, number, number]> = [
    ["missions traversed", base.missions.traversed, now.missions.traversed],
    ["mission rows", base.missions.rows, now.missions.rows],
    ["mission pages", base.missions.pages, now.missions.pages],
    ["main rows", q.rows, n.rows],
    ["main steps", q.steps, n.steps],
    [
      "guide+appendix rows",
      base.questions.mainGuide.rows,
      now.questions.mainGuide.rows,
    ],
    [
      "invitation rows",
      base.questions.invitation.rows,
      now.questions.invitation.rows,
    ],
    ["search literal", base.search.literal, now.search.literal],
    ["search speaker", base.search.speaker, now.search.speaker],
    ["search voice", base.search.voice, now.search.voice],
    ["search regex", base.search.regex, now.search.regex],
    ["timeline main rows", base.timeline.main.rows, now.timeline.main.rows],
    [
      "timeline invitation rows",
      base.timeline.invitation.rows,
      now.timeline.invitation.rows,
    ],
    ["character voices", base.character.voices, now.character.voices],
    ["character archives", base.character.archives, now.character.archives],
    ["character stories", base.character.stories, now.character.stories],
    ["scene records", base.document.scene, now.document.scene],
    ["translations", base.document.translations, now.document.translations],
  ];
  for (const [label, a, b] of counts) if (a !== b) notes.push(grew(label, a, b));

  if (differ(base.questions.invitation.chats, now.questions.invitation.chats))
    notes.push("the invitation chat threads changed");
  if (!now.timeline.main.scenes)
    failures.push("the main timeline has no scenes");
  if (base.character.invitations > 0 && now.character.invitations === 0)
    failures.push("the character lost every invitation scope");
  for (const kind of ["lore", "wiki"] as const) {
    const a = base.document[kind];
    const b = now.document[kind];
    if (a && !b) failures.push(`the ${kind} layering disappeared`);
    if (a && b && differ(a, b)) notes.push(`the ${kind} sample path changed`);
  }
  return { failures, notes };
}

export type BaselineLoad =
  | { ok: true; baseline: Baseline }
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
 * Read a baseline file. A missing, unreadable or malformed baseline is
 * reported instead of silently skipping the comparison: the caller decides
 * whether that is fatal (compare mode) or not (--no-baseline, --write-baseline).
 */
export function loadBaseline(path: string): BaselineLoad {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    return {
      ok: false,
      reason: `baseline ${path} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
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
  return { ok: true, baseline: base };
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

/** Follow `continue` to the last page; fails on loops, gaps or duplicate pages. */
async function readAll(
  args: Record<string, unknown>,
): Promise<{
  data: Data;
  pages: number;
  rows: number;
  quests: number;
  scenes: string[];
}> {
  let cursor: string | undefined;
  let data: Data | undefined;
  let pages = 0;
  let rows = 0;
  let offset = 0;
  let quests = 0;
  const scenes: string[] = [];
  const seen = new Set<string>();
  do {
    data = await dataOf("story", { ...args, cursor });
    expect(typeof data.snapshot === "string", "a page carries no snapshot");
    expect(
      data.offset === offset,
      `page ${pages} starts at ${data.offset}, expected ${offset}`,
    );
    expect(
      Array.isArray(data.rows) && data.rows.length > 0,
      `page ${pages} has no rows`,
    );
    if (cursor) expect(!seen.has(cursor), "a cursor repeated: the reading loops");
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
      if (row.kind === "scene" && typeof row.id === "string")
        scenes.push(row.id);
      if (typeof row.scene === "string") scenes.push(row.scene);
    }
    offset += (data.rows as Data[]).length;
    rows += (data.rows as Data[]).length;
    pages++;
    expect(pages < 20_000, "the reading does not terminate");
  } while ((cursor = data!.next ?? undefined));
  return { data: data!, pages, rows, quests, scenes };
}

// --- main -------------------------------------------------------------------

async function main(): Promise<void> {
  let packageArg: string | null = null;
  let baselinePath: string | null = null;
  let writeBaseline = false;
  let noBaseline = false;
  let fixtureMode = false;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--baseline") baselinePath = argv[++i] ?? null;
    else if (arg === "--write-baseline") writeBaseline = true;
    else if (arg === "--no-baseline") noBaseline = true;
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
      "usage: bun run accept:reading -- <package-directory> [--baseline <path>] [--write-baseline] [--no-baseline] [--fixture]",
    );
    process.exit(2);
  }
  if (noBaseline && (baselinePath !== null || writeBaseline)) {
    console.error(
      "reading-accept: --no-baseline cannot be combined with --baseline or --write-baseline",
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
    const timeline = await dataOf("timeline", { kind: mainKind, target: mainTarget });
    expect(
      Array.isArray(timeline.rows) && timeline.rows.length > 0,
      "the main timeline is empty",
    );
    const mainMissions: string[] = [];
    for (const row of timeline.rows as Data[]) {
      if (!mainMissions.includes(row.mission)) mainMissions.push(row.mission);
      expect(Array.isArray(row.scenes), "a timeline row lists no scenes");
    }
    const firstScene = (timeline.rows as Data[]).flatMap((r) => r.scenes)[0];
    expect(!!firstScene, "the main timeline has no scene to open");
    if (firstScene) {
      const opened = await open(firstScene.open);
      expect(
        Array.isArray(opened.rows),
        "the first timeline scene did not open as a page",
      );
    }
    const timelineInvitation = await dataOf("timeline", {
      kind: "invitation",
      target: invitationTarget,
    });
    expect(
      Array.isArray(timelineInvitation.rows) && timelineInvitation.rows.length > 0,
      "the invitation timeline is empty",
    );

    // Another branch once: a forked scene read along its second choice, or a
    // thread read along its second pick.
    let branchNote = "no forked scene or thread found";
    const sceneIds = [
      ...new Set(main.scenes.filter((id) => id.startsWith("dlg_"))),
    ];
    for (const id of sceneIds.slice(0, 60)) {
      const fork = await dataOf("story", { kind: "scene", target: id });
      if (Array.isArray(fork.choices) && fork.choices.length >= 2) {
        const other = await dataOf("story", {
          kind: "scene",
          target: id,
          choices: [{ id, via: [String(fork.choices[1])] }],
        });
        expect(
          Array.isArray(other.rows) && other.rows.length > 0,
          `the other branch of ${id} read nothing`,
        );
        branchNote = `${id} via ${String(fork.choices[1])}`;
        break;
      }
    }
    if (branchNote.startsWith("no forked scene")) {
      const threads = [
        ...chats,
        ...(((await dataOf("catalog", { scope: "chat" })).rows as Data[]).map(
          (r) => String(r.id),
        )),
      ];
      for (const chatId of threads.slice(0, 20)) {
        const fork = await dataOf("story", { kind: "chat", target: chatId });
        if (Array.isArray(fork.choices) && fork.choices.length >= 2) {
          const other = await readAll({
            kind: "chat",
            target: chatId,
            choices: [{ id: chatId, picks: [2] }],
          });
          expect(other.rows > 0, `the second pick of ${chatId} read nothing`);
          branchNote = `${chatId} picks [2]`;
          break;
        }
      }
    }
    progress(`branch check: ${branchNote}`);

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
    for (let offset = catalogMission.next; offset !== null; ) {
      const page = await dataOf("catalog", { scope: "mission", offset });
      expect(page.offset === offset, "the mission catalog skipped rows");
      for (const row of page.rows as Data[]) missionIds.push(String(row.id));
      missionPages++;
      offset = page.next;
    }
    progress(`traversing ${missionIds.length} missions`);
    let index = 0;
    for (const id of missionIds) {
      index++;
      try {
        const read = await readAll({ kind: "mission", target: id });
        missionRows += read.rows;
        missionPages += read.pages;
        if (read.quests !== read.data.steps) stepsMismatches++;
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

    // --- the summary and the baseline -----------------------------------------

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
          rows: (timeline.rows as Data[]).length,
          scenes: (timeline.rows as Data[]).reduce(
            (n, r) => n + r.scenes.length,
            0,
          ),
        },
        invitation: { rows: (timelineInvitation.rows as Data[]).length },
      },
      character: {
        voices: (voices.rows as Data[]).length,
        archives: (archives.rows as Data[]).length,
        stories: (stories.rows as Data[]).length,
        invitations: (stories.invitations as Data[]).length,
      },
      document: {
        scene: sceneRecords,
        translations: Object.keys(textDoc.translations ?? {}).length,
        lore: lorePath,
        wiki: wikiPath,
      },
    };

    let comparison: Comparison = { failures: [], notes: [] };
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
      comparison = compareBaseline(base!, observed);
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
            wrote,
            failures: comparison.failures,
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
