import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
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
  sha256,
  tempDir,
  useAnchor,
} from "./helpers.js";
import { READING_FILES } from "../../src/reading/contract.js";
import { runStoryCommand } from "../../src/reading/cli.js";
import { GenerationStore } from "../../src/reading/store.js";

const env = envSandbox([
  "EF_STORY_DB",
  "EF_STORY_HOME",
  "EF_STORY_AUTO_INSTALL",
  "EF_STORY_PIN",
  "GITHUB_TOKEN",
]);
const roots: string[] = [];
let root: string;
let home: string;
beforeEach(() => {
  env.beforeEach();
  root = tempDir("ef-cli-");
  roots.push(root);
  home = join(root, "home");
  process.env.EF_STORY_HOME = home;
});
afterEach(() => {
  env.afterEach();
  for (const r of roots.splice(0)) rmTemp(r);
});

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    stdout: (text: string) => void out.push(text),
    stderr: (text: string) => void err.push(text),
    out: () => out.join("\n"),
    err: () => err.join("\n"),
    json: () => {
      try {
        return JSON.parse(out.join("\n")) as Record<string, unknown>;
      } catch {
        return null;
      }
    },
  };
}

/** Run a command with its logs captured, returning code, stdout JSON and stderr text. */
async function story(args: string[], fetcher?: typeof fetch) {
  const streams = io();
  let code = -1;
  const logs = await captureStderr(async () => {
    code = await runStoryCommand(args, streams, { fetcher });
  });
  return {
    code,
    json: streams.json(),
    stdout: streams.out(),
    stderr: streams.err() + logs,
  };
}

describe("story commands", () => {
  test("status describes an empty store and the configuration in force", async () => {
    // The status names the anchor in force, so each half states its own.
    const restoreEmpty = useAnchor(ANCHOR_EMPTY);
    try {
      const r = await story(["status"]);
      expect(r.code).toBe(0);
      expect(r.json).toMatchObject({
        mode: "store",
        state: "unavailable",
        home,
        current: null,
        previous: null,
        generations: [],
        pin: null,
        anchor: { tag: null, ready: false },
        update: { hours: 24, enabled: true },
        autoInstall: true,
      });
      expect(String(r.json.releaseRepository)).toMatch(/^[\w.-]+\/[\w.-]+$/);
    } finally {
      restoreEmpty();
    }
    // A filled anchor is reported as ready to install from, by its tag.
    const restoreFixture = useAnchor(ANCHOR_FIXTURE);
    try {
      const r = await story(["status"]);
      expect(r.code).toBe(0);
      expect(r.json).toMatchObject({
        state: "unavailable",
        current: null,
        anchor: { tag: FIXTURE_TAG, ready: true },
      });
    } finally {
      restoreFixture();
    }
  });

  test("import installs a local package, which becomes the generation to start from", async () => {
    const dir = copyFixture(join(root, "pkg"));
    const imported = await story(["import", dir]);
    expect(imported.code).toBe(0);
    expect(imported.json).toEqual({
      snapshot: fixtureManifest().snapshot,
      tag: FIXTURE_TAG,
      changed: true,
    });
    expect(imported.stderr).toMatch(/重启服务后生效/);

    const status = await story(["status"]);
    expect(status.json).toMatchObject({
      state: "ready",
      current: FIXTURE_TAG,
      previous: null,
    });
    expect(status.json.generations).toHaveLength(1);

    const verified = await story(["verify"]);
    expect(verified.code).toBe(0);
    expect(verified.json).toMatchObject({
      ok: true,
      mode: "store",
      tag: FIXTURE_TAG,
    });

    // Importing the same generation again changes nothing and says so.
    const again = await story(["import", dir]);
    expect(again.json.changed).toBe(false);
    expect(again.stderr).not.toMatch(/重启服务后生效/);
  });

  test("update installs a newer generation; nothing newer leaves the store alone", async () => {
    await story(["import", copyFixture(join(root, "a"))]);
    const none = await story(
      ["update"],
      offlineReleases({ [FIXTURE_TAG]: join(root, "a") }).fetcher,
    );
    expect(none.code).toBe(0);
    expect(none.json).toMatchObject({
      chosen: null,
      installed: null,
      changed: false,
    });

    const newer = "reading-fixture_7_main_1-r3";
    buildPackage(join(root, "b"), {
      selected: selectedVariant(8),
      res: "fixture_7_main_1",
      revision: 3,
    });
    const net = offlineReleases({
      [newer]: join(root, "b"),
      [FIXTURE_TAG]: join(root, "a"),
    });
    const updated = await story(["update"], net.fetcher);
    expect(updated.code).toBe(0);
    expect(updated.json).toMatchObject({
      chosen: newer,
      installed: newer,
      changed: true,
      skipped: [],
    });
    expect(updated.stderr).toMatch(/重启服务后生效/);
    expect((await story(["status"])).json).toMatchObject({
      current: newer,
      previous: FIXTURE_TAG,
    });

    // The listing is read again on every check and a damaged archive is refused.
    const broken = join(root, "broken");
    mkdirSync(broken);
    const files = readPackage(join(root, "b"));
    writeFileSync(
      join(broken, "endfield.sqlite.manifest.json"),
      files["endfield.sqlite.manifest.json"]!,
    );
    writeFileSync(
      join(broken, "endfield.sqlite.coverage.json"),
      files["endfield.sqlite.coverage.json"]!,
    );
    writeFileSync(join(broken, "endfield.sqlite.gz"), "broken");
    const failing = await story(
      ["update"],
      offlineReleases({
        // The newest release advertises a valid manifest but ships a broken archive.
        "reading-fixture_8_main_1-r1": broken,
        [newer]: join(root, "b"),
        [FIXTURE_TAG]: join(root, "a"),
      }).fetcher,
    );
    // The newest allowed release fails verification: reported, pointers held.
    expect(failing.code).toBe(1);
    expect(failing.stderr).toMatch(/不一致|摘要|长度/);
    expect((await story(["status"])).json).toMatchObject({
      current: newer,
      previous: FIXTURE_TAG,
    });
    expect((await story(["verify"])).code).toBe(0);
  });

  test("a later import prunes generations that nothing uses any more", async () => {
    const first = buildPackage(join(root, "g1"), {
      selected: selectedVariant(1),
    });
    buildPackage(join(root, "g2"), { selected: selectedVariant(2) });
    buildPackage(join(root, "g3"), { selected: selectedVariant(3) });
    await story(["import", join(root, "g1")]);
    await story(["import", join(root, "g2")]);
    retireAgo(home, first.snapshot);
    const third = await story(["import", join(root, "g3")]);
    expect(third.code).toBe(0);
    expect((await story(["status"])).json.generations).toHaveLength(2);
    expect(
      existsSync(join(home, "generations", first.snapshot)),
    ).toBe(false);
  });

  test("a pin limits what may be imported or updated", async () => {
    process.env.EF_STORY_PIN = FIXTURE_TAG;
    buildPackage(join(root, "b"), {
      selected: selectedVariant(1),
      res: "fixture_3_main_1",
    });
    const refused = await story(["import", join(root, "b")]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/EF_STORY_PIN/);
    expect(existsSync(join(home, "generations"))).toBe(false);

    const allowed = await story(["import", copyFixture(join(root, "a"))]);
    expect(allowed.code).toBe(0);
    const newer = "reading-fixture_3_main_1-r1";
    const net = offlineReleases({
      [newer]: join(root, "b"),
      [FIXTURE_TAG]: join(root, "a"),
    });
    const update = await story(["update"], net.fetcher);
    expect(update.code).toBe(0);
    expect(update.json).toMatchObject({ chosen: null, changed: false });
    expect(update.json.skipped).toContainEqual({
      tag: newer,
      reason: "已锁定代际",
    });
  });

  test("story install installs even with the automatic startup install off", async () => {
    process.env.EF_STORY_AUTO_INSTALL = "0";
    process.env.EF_STORY_PIN = FIXTURE_TAG;
    const net = offlineReleases({
      [FIXTURE_TAG]: copyFixture(join(root, "a")),
    });
    const r = await story(["install"], net.fetcher);
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({
      state: "ready",
      mode: "store",
      tag: FIXTURE_TAG,
    });
  });

  test("story install repairs a store whose every generation is unusable", async () => {
    // The first half below states the unfilled behavior itself, so it runs
    // with the empty anchor no matter what is committed.
    const restore = useAnchor(ANCHOR_EMPTY);
    try {
      await story(["import", copyFixture(join(root, "a"))]);
      const store = new GenerationStore(home);
      const flip = (databasePath: string) => {
        const bytes = readFileSync(databasePath);
        for (let i = 0; i < 32; i++) bytes[8192 + i] ^= 0xff;
        writeFileSync(databasePath, bytes);
      };
      flip((await store.current())!.databasePath);

      // With the anchor empty the command reports the failed install, and
      // the hinted import form does repair the store.
      const unanchored = await story(["install"]);
      expect(unanchored.code).toBe(1);
      expect(String(unanchored.json.reason)).toMatch(/自动安装文本快照失败/);
      expect(String(unanchored.json.retry)).toMatch(/story import/);
      const second = buildPackage(join(root, "b"), {
        selected: selectedVariant(2),
      });
      expect((await story(["import", join(root, "b")])).code).toBe(0);
      expect((await story(["status"])).json).toMatchObject({
        state: "ready",
        current: FIXTURE_TAG,
        previous: FIXTURE_TAG,
      });

      // With an anchor the same command re-downloads the anchored release
      // and repairs the store by itself.
      flip((await store.current())!.databasePath);
      const anchoredTag = "reading-fixture_5_main_1-r1";
      const anchored = buildPackage(join(root, "c"), {
        selected: selectedVariant(3),
        res: "fixture_5_main_1",
      });
      const restoreAnchored = useAnchor({
        tag: anchoredTag,
        manifestSha256: sha256(
          readPackage(join(root, "c"))[READING_FILES.manifest]!,
        ),
      });
      try {
        const net = offlineReleases({ [anchoredTag]: join(root, "c") });
        const repaired = await story(["install"], net.fetcher);
        expect(repaired.code).toBe(0);
        expect(repaired.json).toMatchObject({
          state: "ready",
          mode: "store",
          tag: anchoredTag,
        });
        expect(await store.pointers()).toEqual({
          current: anchored.snapshot,
          previous: second.snapshot,
        });

        // The unusable generation is not kept forever: once out of the
        // pointers it retires, and a later install drops it.
        buildPackage(join(root, "d"), { selected: selectedVariant(4) });
        buildPackage(join(root, "e"), { selected: selectedVariant(5) });
        await story(["import", join(root, "d")]);
        retireAgo(home, second.snapshot);
        await story(["import", join(root, "e")]);
        expect(
          existsSync(join(home, "generations", second.snapshot)),
        ).toBe(false);
      } finally {
        restoreAnchored();
      }
    } finally {
      restore();
    }
  });

  test("an explicit database is never installed into, updated or replaced", async () => {
    const dir = join(root, "pinned");
    mkdirSync(dir);
    const db = join(dir, "endfield.sqlite");
    writeFileSync(
      db,
      gunzipSync(
        readPackage(copyFixture(join(root, "pkg")))["endfield.sqlite.gz"]!,
      ),
    );
    process.env.EF_STORY_DB = db;

    expect((await story(["import", join(root, "pkg")])).code).toBe(1);
    expect((await story(["update"])).code).toBe(1);
    expect((await story(["install"])).json).toMatchObject({
      state: "ready",
      mode: "explicit",
    });
    expect((await story(["verify"])).json).toMatchObject({
      ok: true,
      mode: "explicit",
    });
    expect((await story(["status"])).json).toMatchObject({
      mode: "explicit",
      state: "ready",
    });
    expect(existsSync(home)).toBe(false);
  });

  test("unknown commands and bad options exit with 2", async () => {
    expect((await story(["explode"])).code).toBe(2);
    expect((await story([])).code).toBe(2);
    expect((await story(["import"])).code).toBe(2);
    expect((await story(["update", "--timeout", "soon"])).code).toBe(2);
    const help = await story(["help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/import <数据包目录>/);
  });
});
