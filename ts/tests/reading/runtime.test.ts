import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { loadStoryConfig } from "../../src/config.js";
import { READING_FILES } from "../../src/reading/contract.js";
import {
  ANCHOR_EMPTY,
  ANCHOR_FIXTURE,
  FIXTURE_TAG,
  buildPackage,
  captureStderr,
  copyFixture,
  envSandbox,
  fixtureManifest,
  offlineReleases,
  readPackage,
  retireAgo,
  rmTemp,
  selectedVariant,
  tempDir,
  useAnchor,
} from "./helpers.js";
import { startReading } from "../../src/reading/runtime.js";
import {
  GenerationStore,
  localPackage,
  type GenerationInfo,
} from "../../src/reading/store.js";

const env = envSandbox([
  "EF_STORY_DB",
  "EF_STORY_HOME",
  "EF_STORY_AUTO_INSTALL",
  "EF_STORY_UPDATE_HOURS",
  "EF_STORY_PIN",
  "EF_DATA_PATH",
  "GITHUB_TOKEN",
]);
let root: string;
let home: string;

beforeEach(() => {
  env.beforeEach();
  root = tempDir("ef-runtime-");
  home = join(root, "home");
  process.env.EF_STORY_HOME = home;
});
afterEach(() => {
  env.afterEach();
  rmTemp(root);
});

describe("text snapshot runtime", () => {
  test("an explicit database is read as-is and never installed into", async () => {
    const pkg = copyFixture(join(root, "pkg"));
    const path = join(root, "pinned", "endfield.sqlite");
    mkdirSync(join(root, "pinned"));
    writeFileSync(path, gunzipSync(readPackage(pkg)["endfield.sqlite.gz"]!));
    const before = readFileSync(path);

    process.env.EF_STORY_DB = path;
    const runtime = await startReading(loadStoryConfig(), { background: true });
    expect(runtime).toMatchObject({
      state: "ready",
      mode: "explicit",
      databasePath: path,
    });
    expect(runtime.snapshot).toBe(fixtureManifest().snapshot);
    expect(runtime.store).toBeNull();
    expect(runtime.update).toBeNull();
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(existsSync(home)).toBe(false);

    process.env.EF_STORY_DB = join(root, "missing.sqlite");
    const missing = await startReading(loadStoryConfig());
    expect(missing.state).toBe("unavailable");
    expect(missing.reason).toMatch(/EF_STORY_DB/);
    expect(missing.retry).toBeNull();
  });

  test("without a generation there is either a bounded install or a retry command", async () => {
    // All three halves below state the unfilled behavior themselves, so the
    // whole test runs with the empty anchor whatever is committed.
    const restore = useAnchor(ANCHOR_EMPTY);
    try {
      process.env.EF_STORY_AUTO_INSTALL = "0";
      // The anchor is empty: the install command could only repeat the
      // failure, so the hint names the import form instead.
      const off = await startReading(loadStoryConfig());
      expect(off).toMatchObject({
        state: "unavailable",
        mode: "store",
        retry: "endfield-mcp story import <数据包目录>",
      });
      expect(off.reason).toMatch(/EF_STORY_AUTO_INSTALL/);

      // With an anchor the hint is the install command, which overrides the
      // switch because a person asked.
      const restoreFixture = useAnchor(ANCHOR_FIXTURE);
      try {
        const anchored = await startReading(loadStoryConfig());
        expect(anchored.retry).toBe("endfield-mcp story install");
        expect(anchored.reason).toMatch(/EF_STORY_AUTO_INSTALL/);
      } finally {
        restoreFixture();
      }

      delete process.env.EF_STORY_AUTO_INSTALL;
      const net = offlineReleases();
      // The anchor is empty again: nothing is downloaded.
      const unanchored = await startReading(loadStoryConfig(), {
        fetcher: net.fetcher,
      });
      expect(unanchored.state).toBe("unavailable");
      expect(unanchored.reason).toMatch(/story import/);
      expect(unanchored.retry).toBe("endfield-mcp story import <数据包目录>");
      expect(net.calls).toEqual([]);
      expect(await new GenerationStore(home).list()).toEqual([]);
    } finally {
      restore();
    }
  });

  test("a first install that fails inside the budget is reported as failed", async () => {
    const restore = useAnchor(ANCHOR_EMPTY);
    try {
      const refusing = (async () => {
        throw Error("connect ECONNREFUSED 127.0.0.1:443");
      }) as typeof fetch;

      // With the anchor empty the install throws at once: nothing is
      // running, so the failure is reported and the retry names import.
      let runtime!: Awaited<ReturnType<typeof startReading>>;
      await captureStderr(async () => {
        runtime = await startReading(loadStoryConfig(), {
          fetcher: refusing,
          firstInstallWaitMs: 5_000,
        });
      });
      expect(runtime.state).toBe("unavailable");
      expect(runtime.reason).toMatch(/自动安装文本快照失败/);
      expect(runtime.reason).toMatch(/没有内置首发文本快照锚点/);
      expect(runtime.reason).not.toMatch(/后台/);
      expect(runtime.retry).toBe("endfield-mcp story import <数据包目录>");

      // With an anchor the fetch failure is the reason and the hint is the
      // install command, which will really retry the download.
      const restoreFixture = useAnchor(ANCHOR_FIXTURE);
      try {
        await captureStderr(async () => {
          runtime = await startReading(loadStoryConfig(), {
            fetcher: refusing,
            firstInstallWaitMs: 5_000,
          });
        });
        expect(runtime.state).toBe("unavailable");
        expect(runtime.reason).toMatch(/自动安装文本快照失败/);
        expect(runtime.reason).toMatch(/ECONNREFUSED/);
        expect(runtime.reason).not.toMatch(/后台/);
        expect(runtime.retry).toBe("endfield-mcp story install");
      } finally {
        restoreFixture();
      }
    } finally {
      restore();
    }
  });

  test("a slow first install does not block startup and lands on the next start", async () => {
    // The fixture anchor makes the first install really download; the
    // stalled archive lets the budget run out first.
    const restore = useAnchor(ANCHOR_FIXTURE);
    try {
      const dir = copyFixture(join(root, "pkg"));
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => (openGate = resolve));
      const net = offlineReleases({ [FIXTURE_TAG]: dir });
      const stalled = (async (input: string | URL | Request) => {
        if (String(input).endsWith(READING_FILES.gzip)) await gate;
        return net.fetcher(input);
      }) as typeof fetch;
      const t0 = Date.now();
      const runtime = await startReading(loadStoryConfig(), {
        fetcher: stalled,
        firstInstallWaitMs: 300,
      });
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(runtime).toMatchObject({
        state: "unavailable",
        mode: "store",
        retry: "endfield-mcp story install",
      });
      expect(runtime.reason).toMatch(/后台/);
      expect(runtime.reason).toMatch(/story install/);
      // Nothing partial is visible while the download is stuck.
      const store = runtime.store!;
      expect(await store.list()).toEqual([]);

      openGate();
      // The generation list fills a moment before the pointer moves, so the
      // poll must wait for the bind, not just for the directory.
      for (
        let i = 0;
        i < 250 && (await store.current())?.tag !== FIXTURE_TAG;
        i++
      ) {
        await Bun.sleep(20);
      }
      expect((await store.current())?.tag).toBe(FIXTURE_TAG);

      const later = await startReading(loadStoryConfig(), {
        background: false,
      });
      expect(later).toMatchObject({ state: "ready", tag: FIXTURE_TAG });
    } finally {
      restore();
    }
  });

  test("binds the installed generation and ignores the old data directory", async () => {
    // Leftovers of the previous data system must never be read as a snapshot.
    const old = join(root, "old-data");
    for (const file of [
      "tables/CharacterTable.json",
      "story/index.json",
      "endfield.sqlite",
    ]) {
      mkdirSync(join(old, file, ".."), { recursive: true });
      writeFileSync(join(old, file), '{"stale": true}');
    }
    process.env.EF_DATA_PATH = old;
    const manifest = buildPackage(join(root, "pkg"), {
      selected: selectedVariant(3),
    });
    await new GenerationStore(home).install(localPackage(join(root, "pkg")));

    const runtime = await startReading(loadStoryConfig(), {
      background: false,
    });
    expect(runtime).toMatchObject({
      state: "ready",
      mode: "store",
      snapshot: manifest.snapshot,
      tag: FIXTURE_TAG,
    });
    expect(runtime.databasePath).toBe(
      join(home, "generations", manifest.snapshot, "endfield.sqlite"),
    );
    expect(runtime.store?.home).toBe(home);
    expect(runtime.update).toEqual({ enabled: true, hours: 24 });
  });

  test("a damaged current generation falls back at start and says so", async () => {
    const store = new GenerationStore(home);
    const first = await store.install(
      localPackage(copyFixture(join(root, "a"))),
    );
    buildPackage(join(root, "b"), { selected: selectedVariant(4) });
    const second = await store.install(localPackage(join(root, "b")));
    writeFileSync(second.info.databasePath, Buffer.alloc(1024, 1));
    let runtime!: Awaited<ReturnType<typeof startReading>>;
    const output = await captureStderr(async () => {
      runtime = await startReading(loadStoryConfig(), { background: false });
    });
    expect(runtime).toMatchObject({
      state: "ready",
      snapshot: first.info.snapshot,
    });
    expect(output).toMatch(/已改用/);
  });

  test("with every generation unusable startup reports the reasons and true hints", async () => {
    // With the anchor empty startup reports instead of trying to install.
    const restore = useAnchor(ANCHOR_EMPTY);
    try {
      const store = new GenerationStore(home);
      const only = await store.install(
        localPackage(copyFixture(join(root, "a"))),
      );
      // Damage past the identity fields: the store has a generation, and it
      // is not usable. Startup must say so instead of trying to install.
      const bytes = readFileSync(only.info.databasePath);
      for (let i = 0; i < 32; i++) bytes[8192 + i] ^= 0xff;
      writeFileSync(only.info.databasePath, bytes);

      let runtime!: Awaited<ReturnType<typeof startReading>>;
      const output = await captureStderr(async () => {
        runtime = await startReading(loadStoryConfig(), { background: false });
      });
      expect(runtime.state).toBe("unavailable");
      expect(runtime.reason).toMatch(/没有可用的文本快照代际/);
      // The anchor is empty, so the hint names verify first, then import.
      expect(runtime.retry).toMatch(/story verify/);
      expect(runtime.retry).toMatch(/story import/);
      expect(output).toMatch(/跳过代际/);
      // Nothing was installed over the damaged generation; it stays in place.
      expect(await store.list()).toHaveLength(1);
      expect(await store.pointers()).toMatchObject({
        current: only.info.snapshot,
      });
    } finally {
      restore();
    }
  });

  test("the background check installs a newer generation without switching this process", async () => {
    const store = new GenerationStore(home);
    const bound = await store.install(
      localPackage(copyFixture(join(root, "a"))),
    );
    const newer = buildPackage(join(root, "b"), {
      selected: selectedVariant(5),
      res: "fixture_9_main_1",
    });
    const net = offlineReleases({
      "reading-fixture_9_main_1-r1": join(root, "b"),
    });
    let runtime!: Awaited<ReturnType<typeof startReading>>;
    const output = await captureStderr(async (output) => {
      runtime = await startReading(loadStoryConfig(), {
        background: true,
        firstCheckDelayMs: 5,
        fetcher: net.fetcher,
      });
      // The notice follows the pointer move by a moment; wait for the words.
      for (let i = 0; i < 200 && !output().includes("重启服务后生效"); i++) {
        await Bun.sleep(20);
      }
    });
    expect((await store.current())?.tag).toBe("reading-fixture_9_main_1-r1");
    expect(runtime.snapshot).toBe(bound.info.snapshot);
    expect(output).toMatch(/重启服务后生效/);
    // The generation this process still reads is not dropped.
    expect(existsSync(bound.info.databasePath)).toBe(true);
    expect(await store.prune()).toEqual([]);
  });

  test("an install prunes generations that nothing uses any more", async () => {
    const store = new GenerationStore(home);
    const oldest = buildPackage(join(root, "a"), {
      selected: selectedVariant(1),
    });
    buildPackage(join(root, "b"), { selected: selectedVariant(2) });
    buildPackage(join(root, "c"), {
      selected: selectedVariant(3),
      res: "fixture_9_main_1",
    });
    await store.install(localPackage(join(root, "a")));
    await store.install(localPackage(join(root, "b")));
    retireAgo(home, oldest.snapshot);
    const net = offlineReleases({
      "reading-fixture_9_main_1-r1": join(root, "c"),
    });
    const output = await captureStderr(async (output) => {
      await startReading(loadStoryConfig(), {
        background: true,
        firstCheckDelayMs: 5,
        fetcher: net.fetcher,
      });
      for (let i = 0; i < 200 && !output().includes("重启服务后生效"); i++) {
        await Bun.sleep(20);
      }
    });
    // The install that moved the pointers also dropped the stale generation.
    expect((await store.list()).map((g) => g.tag)).toEqual([
      "reading-fixture_9_main_1-r1",
      FIXTURE_TAG,
    ]);
    expect(existsSync(join(home, "generations", oldest.snapshot))).toBe(false);
    expect(output).toMatch(/重启服务后生效/);
  });

  test("with a pin the background check leaves the store alone", async () => {
    const store = new GenerationStore(home);
    await store.install(localPackage(copyFixture(join(root, "a"))));
    buildPackage(join(root, "n"), {
      selected: selectedVariant(5),
      res: "fixture_9_main_1",
    });
    buildPackage(join(root, "p"), {
      selected: selectedVariant(6),
      res: "fixture_0_main_1",
    });
    // The pin names a lower-ranked generation than the one installed.
    process.env.EF_STORY_PIN = "reading-fixture_0_main_1-r1";
    const net = offlineReleases({
      "reading-fixture_9_main_1-r1": join(root, "n"),
      "reading-fixture_0_main_1-r1": join(root, "p"),
    });
    await startReading(loadStoryConfig(), {
      background: true,
      firstCheckDelayMs: 5,
      fetcher: net.fetcher,
    });
    await Bun.sleep(60);
    // Not even the listing is fetched: a pin stops the automatic update.
    expect(net.calls).toEqual([]);
    expect((await store.current())?.tag).toBe(FIXTURE_TAG);
    expect((await store.list()).map((g) => g.tag)).toEqual([FIXTURE_TAG]);
  });

  test("without a pin the background check never moves current backwards", async () => {
    const store = new GenerationStore(home);
    await store.install(localPackage(copyFixture(join(root, "a"))));
    buildPackage(join(root, "o"), {
      selected: selectedVariant(6),
      res: "fixture_0_main_1",
      revision: 9,
    });
    const net = offlineReleases({
      "reading-fixture_0_main_1-r9": join(root, "o"),
    });
    await startReading(loadStoryConfig(), {
      background: true,
      firstCheckDelayMs: 5,
      fetcher: net.fetcher,
    });
    await Bun.sleep(60);
    expect((await store.current())?.tag).toBe(FIXTURE_TAG);
    expect(await store.list()).toHaveLength(1);
  });

  test("a generation removed between resolving and leasing is not fatal", async () => {
    const first = buildPackage(join(root, "g1"), {
      selected: selectedVariant(1),
    });
    buildPackage(join(root, "g2"), { selected: selectedVariant(2) });
    const store = new GenerationStore(home);
    await store.install(localPackage(join(root, "g1")));
    await store.install(localPackage(join(root, "g2")));
    // Startup would bind the current generation; a prune that scanned before
    // the lease was written removes it right at that moment.
    const lease = GenerationStore.prototype.lease;
    let strikes = 1;
    GenerationStore.prototype.lease = async function (
      this: GenerationStore,
      info: GenerationInfo,
    ) {
      if (strikes-- > 0) rmSync(info.dir, { recursive: true, force: true });
      return lease.call(this, info);
    };
    try {
      let runtime!: Awaited<ReturnType<typeof startReading>>;
      const output = await captureStderr(async () => {
        runtime = await startReading(loadStoryConfig(), { background: false });
      });
      // The bind resolved again and fell back to the older generation.
      expect(runtime).toMatchObject({
        state: "ready",
        snapshot: first.snapshot,
      });
      expect(output).toMatch(/已改用/);
    } finally {
      GenerationStore.prototype.lease = lease;
    }
  });

  test("a switched-off update period schedules nothing", async () => {
    process.env.EF_STORY_UPDATE_HOURS = "0";
    await new GenerationStore(home).install(
      localPackage(copyFixture(join(root, "a"))),
    );
    buildPackage(join(root, "b"), {
      selected: selectedVariant(6),
      res: "fixture_9_main_1",
    });
    const net = offlineReleases({
      "reading-fixture_9_main_1-r1": join(root, "b"),
    });
    const runtime = await startReading(loadStoryConfig(), {
      background: true,
      firstCheckDelayMs: 5,
      fetcher: net.fetcher,
    });
    expect(runtime.update).toEqual({ enabled: false, hours: 0 });
    await Bun.sleep(60);
    expect(net.calls).toEqual([]);
  });
});
