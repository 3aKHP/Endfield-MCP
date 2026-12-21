/**
 * Regression tests for runtime hardening, query boundaries, lease recycling,
 * contract/config parity, and archive error classification.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindWikiConfig, searchWiki } from "../../src/api/endfieldWiki.js";
import { loadArtworkConfig, loadConfig, loadStoryConfig } from "../../src/config.js";
import { bindCharacterStore } from "../../src/data/characters.js";
import { SnapshotStore } from "../../src/data/snapshotStore.js";
import { bindTextStore } from "../../src/data/texts.js";
import { bindWorldviewStore } from "../../src/data/worldview.js";
import { ReadingAccess, UnavailableError } from "../../src/reading/access.js";
import { runStoryCommand } from "../../src/reading/cli.js";
import { READING_FILES, verifyManifest } from "../../src/reading/contract.js";
import { parseCoverage } from "../../src/reading/coverage.js";
import { parseReadingTag } from "../../src/reading/discovery.js";
import { acquireLease, hasLiveLease } from "../../src/reading/generation.js";
import { install } from "../../src/reading/install.js";
import { catalog } from "../../src/reading/queries/catalog.js";
import { characterSection } from "../../src/reading/queries/character.js";
import { readDocument } from "../../src/reading/queries/document.js";
import { search } from "../../src/reading/queries/search.js";
import { readStory } from "../../src/reading/queries/story.js";
import { cursorOf, readingBinding } from "../../src/reading/story.js";
import { SnapshotReader } from "../../src/reading/reader.js";
import { searchRegex } from "../../src/reading/regexSearch.js";
import { namesMainScope } from "../../src/reading/scopeCatalog.js";
import { GenerationStore, localPackage } from "../../src/reading/store.js";
import { discover, update } from "../../src/reading/updater.js";
import {
  processNamespaceContext,
  processStartTime,
} from "../../src/utils/process.js";
import {
  buildPackage,
  copyFixture,
  envSandbox,
  FIXTURE_TAG,
  offlineReleases,
  rmTemp,
  selectedVariant,
} from "./helpers.js";
import { synthetic } from "./synthetic.js";

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ef-hardening-"));
  dirs.push(dir);
  return dir;
};

const env = envSandbox([
  "EF_STORY_HOME",
  "EF_STORY_DB",
  "EF_STORY_AUTO_INSTALL",
  "EF_TRANSPORT",
  "PORT",
]);

beforeEach(() => {
  env.beforeEach();
});

afterEach(async () => {
  env.afterEach();
  while (dirs.length) await rmTemp(dirs.pop()!);
});

describe("query & tool runtime boundaries", () => {
  test("ef_character fails with UnavailableError before touching character store when unavailable", () => {
    const access = ReadingAccess.unavailable("尚未安装文本快照", "endfield-mcp story install");
    expect(() =>
      characterSection(access, {
        name: "管理员",
        section: "basic",
        lang: "CN",
        offset: 0,
      }),
    ).toThrow(UnavailableError);
  });

  test("ef_catalog character open carries required section='basic' and rejects blank query/parent", async () => {
    const dir = scratch();
    const pkg = join(dir, "pkg");
    const dbPath = join(dir, "endfield.sqlite");
    const manifest = buildPackage(pkg, { mutate: synthetic });
    const buf = await Bun.file(join(pkg, READING_FILES.gzip)).arrayBuffer();
    writeFileSync(dbPath, Bun.gunzipSync(new Uint8Array(buf)));
    const reader = SnapshotReader.open(dbPath);
    try {
      const store = new SnapshotStore(reader.db, reader.snapshot);
      bindTextStore(store);
      bindCharacterStore(store);
      bindWorldviewStore(store);
      const access = ReadingAccess.ready(reader, FIXTURE_TAG, manifest.database.bytes);

      const list = catalog(access, { scope: "character", offset: 0 });
      expect(list.rows.length).toBeGreaterThan(0);
      const first = list.rows[0] as { open: { tool: string; arguments: Record<string, unknown> } };
      expect(first.open.tool).toBe("ef_character");
      expect(first.open.arguments.section).toBe("basic");

      expect(() => catalog(access, { scope: "lore", parent: "cat", query: "   ", offset: 0 })).toThrow(
        /query 不能为空/,
      );
      expect(() => catalog(access, { scope: "lore", parent: "  ", query: "x", offset: 0 })).toThrow(
        /parent 不能为空/,
      );

      // Verify ef_document(kind="text") preserves lang on continuation when > 40 refs exist.
      const rw = new Database(dbPath);
      for (let i = 0; i < 45; i++) {
        rw.query(
          "insert into origin(k,kind,src,scene,actor,seq) values(?,?,?,?,?,?)",
        ).run("s_line1", "dlg", `dlg_m_fixture_1#extra_${i}`, "dlg_m_fixture_1", "合成干员", i);
      }
      rw.close();

      const doc = readDocument(access, {
        kind: "text",
        target: "s_line1",
        lang: "EN",
        offset: 0,
      });
      expect(doc.continue).toBeDefined();
      expect(doc.continue?.arguments.lang).toBe("EN");

      // Verify English search opener propagates lang="EN" to ef_document.
      const enNeedle = String(doc.body ?? "").slice(0, 6);
      expect(enNeedle.length).toBeGreaterThan(0);
      const res = await search(access, {
        scope: "all",
        query: enNeedle,
        mode: "literal",
        lang: "EN",
        offset: 0,
      });
      expect(res.rows.length).toBeGreaterThan(0);
      expect(res.rows[0]?.open.arguments.lang).toBe("EN");

      // Verify empty scene rejects a correctly bound non-zero cursor offset.
      const rw2 = new Database(dbPath);
      rw2
        .query("insert into graph(id,data) values(?,?)")
        .run("dlg_empty_1", JSON.stringify({ entries: [], nodes: [], edges: [] }));
      rw2.close();
      const emptyFirst = readStory(access, {
        kind: "scene",
        target: "dlg_empty_1",
        lang: "CN",
        choices: [],
        guide: false,
        appendix: false,
      });
      expect(emptyFirst.kind).toBe("page");
      const binding = readingBinding(
        reader.snapshot,
        "scene",
        "dlg_empty_1",
        "CN",
        [],
        [],
      );
      const nonZeroCursor = cursorOf(reader.snapshot, binding, 1);
      expect(() =>
        readStory(access, {
          kind: "scene",
          target: "dlg_empty_1",
          lang: "CN",
          choices: [],
          guide: false,
          appendix: false,
          cursor: nonZeroCursor,
        }),
      ).toThrow(/无效页码/);
      const nonEmpty = readStory(access, {
        kind: "scene",
        target: "dlg_m_fixture_1",
        lang: "CN",
        choices: [],
        guide: false,
        appendix: false,
      });
      expect(nonEmpty.kind).toBe("page");
    } finally {
      reader.close();
    }
  });

  test("namesMainScope escapes all dots in multi-dot version ids", () => {
    expect(namesMainScope("1.1.2 主线", "1.1.2")).toBe(true);
    expect(namesMainScope("1.1x2 主线", "1.1.2")).toBe(false);
  });

  test("regexSearch skips inside worker and preserves exact offset paging", async () => {
    const dir = scratch();
    const dbPath = join(dir, "regex.sqlite");
    const db = new Database(dbPath);
    db.exec("create table words(lang text, k text, body text, primary key(lang,k))");
    db.exec("create table origin(k text, kind text, src text, scene text, actor text, seq integer)");
    for (let i = 0; i < 8; i++) {
      const k = `k${String(i).padStart(2, "0")}`;
      db.query("insert into words values('CN', ?, ?)").run(k, `alpha-${i}`);
    }
    const page1 = await searchRegex(db, {
      query: "alpha-\\d",
      lang: "CN",
      offset: 0,
      limit: 3,
    });
    const page2 = await searchRegex(db, {
      query: "alpha-\\d",
      lang: "CN",
      offset: 3,
      limit: 3,
    });
    const page3 = await searchRegex(db, {
      query: "alpha-\\d",
      lang: "CN",
      offset: 6,
      limit: 3,
    });
    db.close();
    expect(page1.rows.map((r) => r.k)).toEqual(["k00", "k01", "k02"]);
    expect(page1.next).toBe(3);
    expect(page2.rows.map((r) => r.k)).toEqual(["k03", "k04", "k05"]);
    expect(page2.next).toBe(6);
    expect(page3.rows.map((r) => r.k)).toEqual(["k06", "k07"]);
    expect(page3.next).toBeNull();
  });
});

describe("lease lifecycle, namespace safety & pruning protection", () => {
  test("acquireLease writes atomically, preserves fresh partial leases, and scopes PID recycling to same Linux namespace", async () => {
    const dir = scratch();
    const release = await acquireLease(dir);
    expect(readdirSync(dir).some((n) => n.endsWith(".tmp"))).toBe(false);
    expect(await hasLiveLease(dir)).toBe(true);
    await release();
    await release();
    expect(await hasLiveLease(dir)).toBe(false);

    // Fresh empty, partial, or JSON-null lease keeps its grace-period protection.
    const emptyLease = join(dir, "lease-99999-empty");
    writeFileSync(emptyLease, "");
    expect(await hasLiveLease(dir)).toBe(true);
    writeFileSync(emptyLease, '{"pid":');
    expect(await hasLiveLease(dir)).toBe(true);
    writeFileSync(emptyLease, "null");
    expect(await hasLiveLease(dir)).toBe(true);
    // Once older than LEASE_GRACE_MS, unparseable/null junk is no longer live.
    const old = new Date(Date.now() - 25 * 60 * 60_000);
    utimesSync(emptyLease, old, old);
    expect(await hasLiveLease(dir)).toBe(false);

    if (process.platform === "linux") {
      const curStart = processStartTime(process.pid);
      const ns = processNamespaceContext();
      expect(curStart).not.toBeNull();
      expect(ns).not.toBeNull();

      // Same boot + PID namespace with different startTime => recycled, unlinked.
      const stalePath = join(dir, `lease-${process.pid}-stale`);
      writeFileSync(
        stalePath,
        JSON.stringify({
          pid: process.pid,
          at: Date.now(),
          startTime: `${curStart}999`,
          bootId: ns!.bootId,
          pidNs: ns!.pidNs,
        }),
      );
      expect(await hasLiveLease(dir)).toBe(false);
      expect(existsSync(stalePath)).toBe(false);

      // Different PID namespace (e.g. sibling container sharing volume) => preserved
      // even past 24 hours because PID cannot be checked across namespaces.
      const foreignPath = join(dir, `lease-${process.pid}-foreign`);
      writeFileSync(
        foreignPath,
        JSON.stringify({
          pid: process.pid,
          at: Date.now() - 48 * 60 * 60_000,
          startTime: `${curStart}999`,
          bootId: ns!.bootId,
          pidNs: "pid:[9999999999]",
        }),
      );
      utimesSync(foreignPath, old, old);
      expect(await hasLiveLease(dir)).toBe(true);
      expect(existsSync(foreignPath)).toBe(true);
    }
  });

  test("pruneGenerations preserves protected, leased, and incompatible/unreadable generations", async () => {
    const dir = scratch();
    const home = join(dir, "home");
    const store = new GenerationStore(home);
    const p1 = buildPackage(join(dir, "p1"), {
      selected: selectedVariant(1),
      res: "fixture_1_main_1",
    });
    const p2 = buildPackage(join(dir, "p2"), {
      selected: selectedVariant(2),
      res: "fixture_2_main_1",
    });
    await store.install(localPackage(join(dir, "p1")));
    await store.install(localPackage(join(dir, "p2")));

    // Simulate an older installed manifest (omitted producer.commit) on previous
    // AND an unreferenced unreadable generation that still holds a DB.
    const prevDir = join(home, "generations", p1.snapshot);
    const prevManifestPath = join(prevDir, READING_FILES.manifest);
    const legacyManifest = JSON.parse(readFileSync(prevManifestPath, "utf8"));
    delete legacyManifest.producer.commit;
    writeFileSync(prevManifestPath, JSON.stringify(legacyManifest));

    const extraSnap = "9".repeat(64);
    const extraDir = join(home, "generations", extraSnap);
    mkdirSync(extraDir, { recursive: true });
    writeFileSync(join(extraDir, READING_FILES.database), "present");
    writeFileSync(join(extraDir, READING_FILES.manifest), JSON.stringify(legacyManifest));

    await store.prune();
    expect(existsSync(prevDir)).toBe(true);
    expect(existsSync(extraDir)).toBe(true);
  });

  test("same-snapshot newer revision updates tag metadata cleanly and stops re-downloads", async () => {
    const dir = scratch();
    const home = join(dir, "home");
    const store = new GenerationStore(home);
    const r1 = buildPackage(join(dir, "r1"), {
      selected: selectedVariant(1),
      res: "fixture_3_main_1",
      revision: 1,
    });
    const r2 = buildPackage(join(dir, "r2"), {
      selected: selectedVariant(1),
      res: "fixture_3_main_1",
      revision: 2,
    });
    expect(r1.snapshot).toBe(r2.snapshot);
    expect(r1.database.sha256).toBe(r2.database.sha256);

    await store.install(localPackage(join(dir, "r1")));
    expect((await store.current())?.tag).toBe("reading-fixture_3_main_1-r1");

    const net = offlineReleases({
      "reading-fixture_3_main_1-r1": join(dir, "r1"),
      "reading-fixture_3_main_1-r2": join(dir, "r2"),
    });
    const first = await update(store, {
      repo: "3aKHP/endfield-data-pipeline",
      fetcher: net.fetcher,
    });
    expect(first.changed).toBe(true);
    expect(first.installed?.tag).toBe("reading-fixture_3_main_1-r2");

    // Second update sees installed tag == r2 and does not download again.
    const second = await update(store, {
      repo: "3aKHP/endfield-data-pipeline",
      fetcher: net.fetcher,
    });
    expect(second.chosen).toBeNull();
    expect(second.changed).toBe(false);
  });
});

describe("contract, tag, config, archive & updater guards", () => {
  test("parseReadingTag and EF_STORY_PIN enforce canonical format and safe integers", () => {
    expect(parseReadingTag("reading-a_1-r01")).toBeNull();
    expect(parseReadingTag("reading-a/b_1-r1")).toBeNull();
    expect(parseReadingTag("reading-a b_1-r1")).toBeNull();
    expect(parseReadingTag("reading-a_1-r1")).toEqual({ res: "a_1", revision: 1 });

    expect(() => loadStoryConfig({ EF_STORY_PIN: "reading-a/b_1-r1" })).toThrow("EF_STORY_PIN");
    expect(() => loadStoryConfig({ EF_STORY_PIN: "reading-nodigits-r1" })).toThrow("EF_STORY_PIN");
    expect(() =>
      loadStoryConfig({ EF_STORY_PIN: "reading-a_1-r99999999999999999999" }),
    ).toThrow("EF_STORY_PIN");

    // PORT is ignored in stdio mode and strictly validated in http mode.
    process.env.EF_TRANSPORT = "stdio";
    process.env.PORT = "not-a-port";
    expect(loadConfig().transport).toBe("stdio");

    process.env.EF_TRANSPORT = "http";
    process.env.PORT = "not-a-port";
    expect(() => loadConfig()).toThrow(/PORT/);
    process.env.PORT = "70000";
    expect(() => loadConfig()).toThrow(/PORT/);
    process.env.PORT = "5111";
    expect(loadConfig().httpPort).toBe(5111);
  });

  test("verifyManifest rejects empty inputs.indexes and omitted producer.commit; parseCoverage validates levels", () => {
    const dir = scratch();
    const pkg = copyFixture(join(dir, "pkg"));
    const manifest = JSON.parse(readFileSync(join(pkg, READING_FILES.manifest), "utf8"));
    const emptyIdx = structuredClone(manifest);
    emptyIdx.inputs.indexes = {};
    expect(() => verifyManifest(emptyIdx)).toThrow(/inputs\.indexes/);

    const missingCommit = structuredClone(manifest);
    delete missingCommit.producer.commit;
    expect(() => verifyManifest(missingCommit)).toThrow(/producer\.commit/);

    const cov = JSON.parse(readFileSync(join(pkg, READING_FILES.coverage), "utf8"));
    const badLevels = structuredClone(cov);
    badLevels.levels = { level: -1 };
    expect(() => parseCoverage(JSON.stringify(badLevels), verifyManifest(manifest))).toThrow(
      /levels/,
    );
  });

  test("install reports corrupt gzip as archive corruption, not disk full", async () => {
    const dir = scratch();
    const pkg = copyFixture(join(dir, "pkg"));
    const corrupt = Buffer.from("not-a-gzip-stream-at-all");
    const mPath = join(pkg, READING_FILES.manifest);
    const m = JSON.parse(readFileSync(mPath, "utf8"));
    m.gzip = {
      bytes: corrupt.length,
      sha256: createHash("sha256").update(corrupt).digest("hex"),
    };
    writeFileSync(join(pkg, READING_FILES.gzip), corrupt);
    writeFileSync(mPath, JSON.stringify(m));

    let errMsg = "";
    try {
      await install(pkg, join(dir, "out.sqlite"));
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toMatch(/压缩包损坏或解压失败/);
    expect(errMsg).not.toMatch(/磁盘可能已满/);
  });

  test.skipIf(process.platform === "win32")(
    "install reports unreadable archive as read failure, not disk full write failure",
    async () => {
      const dir = scratch();
      const pkg = copyFixture(join(dir, "pkg"));
      const gzPath = join(pkg, READING_FILES.gzip);
      chmodSync(gzPath, 0o000);
      try {
        let errMsg = "";
        try {
          await install(pkg, join(dir, "out.sqlite"));
        } catch (err) {
          errMsg = err instanceof Error ? err.message : String(err);
        }
        expect(errMsg).toMatch(/读取压缩包失败/);
        expect(errMsg).not.toMatch(/写入临时文件失败|磁盘可能已满/);
      } finally {
        chmodSync(gzPath, 0o644);
      }
    },
  );

  test("updater discover honors AbortSignal and checks free space before downloading gzip", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      discover({
        repo: "3aKHP/endfield-data-pipeline",
        signal: controller.signal,
        fetcher: (async (_url: unknown, init?: RequestInit) => {
          if (init?.signal?.aborted) throw init.signal.reason ?? new Error("aborted");
          return new Response("[]", { status: 200 });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/cancelled|aborted/);

    const dir = scratch();
    const pkg = buildPackage(join(dir, "p1"), {
      selected: selectedVariant(1),
      res: "fixture_2_main_1",
    });
    let gzipFetched = false;
    const net = offlineReleases({ "reading-fixture_2_main_1-r1": join(dir, "p1") });
    const spyFetch: typeof fetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (String(input).endsWith(READING_FILES.gzip)) gzipFetched = true;
      return net.fetcher(input, init);
    }) as typeof fetch;

    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const store = new GenerationStore(home, { freeBytes: async () => 1 });
    await expect(
      update(store, {
        repo: "3aKHP/endfield-data-pipeline",
        fetcher: spyFetch,
      }),
    ).rejects.toThrow(/磁盘空间不足/);
    expect(gzipFetched).toBe(false);
    expect(pkg.snapshot).toHaveLength(64);
  });

  test("story update emits JSON and stderr reason when store is unavailable", async () => {
    const dir = scratch();
    process.env.EF_STORY_HOME = join(dir, "empty-home");
    process.env.EF_STORY_AUTO_INSTALL = "0";
    const out: string[] = [];
    const err: string[] = [];
    const code = await runStoryCommand(["update"], {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join(""));
    expect(parsed.state).toBe("unavailable");
    expect(err.join("")).toMatch(/尚未安装文本快照/);
  });

  test("searchWiki search-title-disabled error names mode='text'", async () => {
    const origFetch = globalThis.fetch;
    bindWikiConfig({
      wikiEndpoint: "https://endfield.wiki.gg/api.php",
      wikiReferer: "https://endfield.wiki.gg/",
      wikiUserAgent: "test-ua",
      transport: "stdio",
      httpPort: 3000,
      httpHost: "127.0.0.1",
      story: loadStoryConfig({}),
      artwork: loadArtworkConfig({}),
    });
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: "search-title-disabled" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    try {
      await expect(searchWiki("Endfield", 5, "title")).rejects.toThrow(/mode="text"/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
