import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  FIXTURE_TAG,
  buildPackage,
  captureStderr,
  copyFixture,
  fixtureManifest,
  readPackage,
  rmTemp,
  selectedVariant,
  tempDir,
} from "./helpers.js";
import { READING_FILES } from "../../src/reading/contract.js";
import { readCoverage } from "../../src/reading/coverage.js";
import { LockBusyError } from "../../src/reading/lock.js";
import {
  checkDatabaseIdentity,
  inspectDatabase,
} from "../../src/reading/generation.js";
import { install } from "../../src/reading/install.js";
import {
  GenerationStore,
  localPackage,
  type GenerationStore as Store,
} from "../../src/reading/store.js";
import {
  quickCheckFailure,
  verifyDatabase,
} from "../../src/reading/verifyDatabase.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmTemp(d);
});
function sandbox(): { dir: string; home: string; store: Store } {
  const dir = tempDir("ef-store-");
  dirs.push(dir);
  const home = join(dir, "home");
  return { dir, home, store: new GenerationStore(home) };
}

const listing = (path: string): string[] => {
  try {
    return readdirSync(path).sort();
  } catch {
    return [];
  }
};

describe("generation store", () => {
  test("installs, updates, keeps the previous generation and resolves the current one", async () => {
    const { dir, store } = sandbox();
    const a = buildPackage(join(dir, "a"));
    const b = buildPackage(join(dir, "b"), { selected: selectedVariant(1) });

    const first = await store.install(localPackage(join(dir, "a")));
    expect(first.changed).toBe(true);
    expect(first.info.tag).toBe(FIXTURE_TAG);
    expect(await store.pointers()).toEqual({
      current: a.snapshot,
      previous: null,
    });
    expect(
      readFileSync(join(first.info.dir, "endfield.sqlite")).byteLength,
    ).toBe(a.database.bytes);
    expect(first.info.manifest).toEqual(a);

    const second = await store.install(localPackage(join(dir, "b")));
    expect(second.changed).toBe(true);
    expect(await store.pointers()).toEqual({
      current: b.snapshot,
      previous: a.snapshot,
    });
    expect((await store.list()).map((g) => g.snapshot).sort()).toEqual(
      [a.snapshot, b.snapshot].sort(),
    );
    expect((await store.resolve()).info?.snapshot).toBe(b.snapshot);

    // Installing the generation that is already current changes nothing.
    const again = await store.install(localPackage(join(dir, "b")));
    expect(again.changed).toBe(false);
    expect(await store.pointers()).toEqual({
      current: b.snapshot,
      previous: a.snapshot,
    });
    expect(listing(join(dir, "home", "staging"))).toEqual([]);
  });

  test("a failed update keeps the old generation current and leaves no staging", async () => {
    const { dir, home, store } = sandbox();
    copyFixture(join(dir, "a"));
    await store.install(localPackage(join(dir, "a")));
    const before = await store.pointers();
    mkdirSync(join(dir, "broken"));
    writeFileSync(
      join(dir, "broken", "endfield.sqlite.manifest.json"),
      '{"schema":"nope"}',
    );
    writeFileSync(join(dir, "broken", "endfield.sqlite.coverage.json"), "{}");
    writeFileSync(join(dir, "broken", "endfield.sqlite.gz"), "not gzip");

    await expect(
      store.install(localPackage(join(dir, "broken"))),
    ).rejects.toThrow();
    expect(await store.pointers()).toEqual(before);
    expect((await store.resolve()).info?.tag).toBe(FIXTURE_TAG);
    expect(listing(join(home, "staging"))).toEqual([]);
    expect(listing(join(home, "generations"))).toEqual([before.current]);
  });

  test("falls back to the previous generation when the current database is damaged", async () => {
    const { dir, store } = sandbox();
    await store.install(localPackage(copyFixture(join(dir, "a"))));
    buildPackage(join(dir, "b"), { selected: selectedVariant(2) });
    const newer = await store.install(localPackage(join(dir, "b")));
    const damaged = join(newer.info.dir, "endfield.sqlite");
    writeFileSync(damaged, Buffer.alloc(4096, 0x5a));

    const resolution = await store.resolve();
    expect(resolution.info?.tag).toBe(FIXTURE_TAG);
    expect(resolution.fellBackFrom).toBe(newer.info.snapshot);
    expect(resolution.rejected[newer.info.snapshot]).toBeTruthy();
  });

  test("damage past the identity fields fails the integrity check at bind", async () => {
    const { dir, store } = sandbox();
    await store.install(localPackage(copyFixture(join(dir, "a"))));
    buildPackage(join(dir, "b"), { selected: selectedVariant(2) });
    const newer = await store.install(localPackage(join(dir, "b")));
    // Flip a page header well inside the library: `user_version` and the
    // snapshot row still read fine, so only the integrity check catches it.
    const bytes = readFileSync(newer.info.databasePath);
    for (let i = 0; i < 32; i++) bytes[8192 + i] ^= 0xff;
    writeFileSync(newer.info.databasePath, bytes);
    expect(() => checkDatabaseIdentity(newer.info.databasePath)).not.toThrow();

    const resolution = await store.resolve();
    expect(resolution.info?.tag).toBe(FIXTURE_TAG);
    expect(resolution.fellBackFrom).toBe(newer.info.snapshot);
    expect(resolution.rejected[newer.info.snapshot]).toMatch(
      /malformed|quick_check/,
    );
  });

  test("a quick_check that reports instead of throwing keeps the diagnosis", async () => {
    const { dir, store } = sandbox();
    await store.install(localPackage(copyFixture(join(dir, "a"))));
    buildPackage(join(dir, "b"), { selected: selectedVariant(2) });
    const newer = await store.install(localPackage(join(dir, "b")));
    // This page damage makes the pragma report several rows instead of
    // throwing; the recorded reason must carry them, not just the first.
    const bytes = readFileSync(newer.info.databasePath);
    for (let i = 0; i < 32; i++) bytes[20480 + i] ^= 0xff;
    writeFileSync(newer.info.databasePath, bytes);
    expect(() => checkDatabaseIdentity(newer.info.databasePath)).not.toThrow();

    const resolution = await store.resolve();
    expect(resolution.info?.tag).toBe(FIXTURE_TAG);
    const reason = resolution.rejected[newer.info.snapshot]!;
    expect(reason).toMatch(/btreeInitPage\(\) returns error code 11/);
    expect(reason).toMatch(/wrong # of entries in index/);
    expect(reason).not.toMatch(/共 \d+ 行/);

    // The install-time verifier reports the same rows for the same damage.
    const damaged = join(dir, "damaged.sqlite");
    const pkg = copyFixture(join(dir, "pkg"));
    const plain = gunzipSync(readPackage(pkg)[READING_FILES.gzip]!);
    for (let i = 0; i < 32; i++) plain[20480 + i] ^= 0xff;
    writeFileSync(damaged, plain);
    const coverage = await readCoverage(pkg, fixtureManifest());
    expect(() =>
      verifyDatabase(damaged, fixtureManifest(), coverage),
    ).toThrow(/wrong # of entries in index/);

    // A long report (real damage lists every never-used page) is capped:
    // the leading lines survive and the total is stated.
    const long = Array.from(
      { length: 101 },
      (_, i) => `Page ${i + 3}: never used`,
    );
    const capped = quickCheckFailure(long).message;
    expect(capped).toMatch(/共 101 行/);
    expect(capped.length).toBeLessThan(400);
    expect(quickCheckFailure(long.slice(0, 4)).message).not.toMatch(/共/);

    // The real library delivers the whole report as one row with embedded
    // newlines; the cap counts lines, so that form is capped as well.
    const oneRow = quickCheckFailure([
      "*** in database main ***\nTree 3 page 3: btreeInitPage() returns error code 11\n" +
        Array.from({ length: 99 }, (_, i) => `Page ${i + 18}: never used`).join(
          "\n",
        ),
    ]).message;
    expect(oneRow).toMatch(/btreeInitPage\(\) returns error code 11/);
    expect(oneRow).toMatch(/共 101 行/);
    expect(oneRow).not.toMatch(/Page 30/);
    expect(oneRow.length).toBeLessThan(400);
    expect(oneRow).not.toMatch(/\n/);
  });

  test("a repeated install replaces a damaged generation and keeps a healthy one", async () => {
    const { dir, home, store } = sandbox();
    const pkg = copyFixture(join(dir, "a"));
    await store.install(localPackage(pkg));
    const snapshot = (await store.current())!.snapshot;
    const dbPath = join(home, "generations", snapshot, READING_FILES.database);
    const metaPath = join(home, "generations", snapshot, "meta.json");
    const pristine = readFileSync(dbPath);
    const metaBefore = readFileSync(metaPath, "utf8");

    // A healthy generation is trusted as it is: same report, bytes and
    // metadata untouched.
    const healthy = await captureStderr(async () => {
      const outcome = await store.install(localPackage(pkg));
      expect(outcome.changed).toBe(false);
    });
    expect(readFileSync(dbPath).equals(pristine)).toBe(true);
    expect(readFileSync(metaPath, "utf8")).toBe(metaBefore);
    expect(healthy).not.toMatch(/替换/);

    // Damage past the identity fields: the identity reads fine, so the
    // repeat install is the only repair — it must replace the directory
    // with the copy it just verified. The pointer already names this
    // snapshot, so `changed` stays false and the WARN line is the record.
    const bytes = Buffer.from(pristine);
    for (let i = 0; i < 32; i++) bytes[8192 + i] ^= 0xff;
    writeFileSync(dbPath, bytes);
    const output = await captureStderr(async () => {
      const outcome = await store.install(localPackage(pkg));
      expect(outcome.changed).toBe(false);
    });
    expect(output).toMatch(/校验失败/);
    expect(output).toMatch(/替换/);
    expect(readFileSync(dbPath).equals(pristine)).toBe(true);
    expect(listing(join(home, "staging"))).toEqual([]);
    expect((await store.resolve()).info?.snapshot).toBe(snapshot);
    await store.verify();
  });

  test("a held lock blocks a second writer and a stale lock is taken over", async () => {
    const { home, store } = sandbox();
    const dir = tempDir("ef-store-pkg-");
    dirs.push(dir);
    copyFixture(join(dir, "a"));
    const lock = join(home, "lock");
    await store.open();
    mkdirSync(lock);
    writeFileSync(
      join(lock, "owner"),
      JSON.stringify({ pid: process.pid, at: Date.now() }),
    );
    const impatient = new GenerationStore(home, { lockWaitMs: 300 });
    await expect(
      impatient.install(localPackage(join(dir, "a"))),
    ).rejects.toBeInstanceOf(LockBusyError);

    // A writer whose process is gone is stale, whatever the lock's age.
    const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await child.exited;
    writeFileSync(
      join(lock, "owner"),
      JSON.stringify({ pid: child.pid, at: Date.now() }),
    );
    const outcome = await store.install(localPackage(join(dir, "a")));
    expect(outcome.changed).toBe(true);
    expect(listing(home)).not.toContain("lock");

    // A lock older than any bounded install is stale even with a live owner.
    mkdirSync(lock);
    writeFileSync(
      join(lock, "owner"),
      JSON.stringify({ pid: process.pid, at: 0 }),
    );
    const old = new Date(Date.now() - 31 * 60_000);
    utimesSync(lock, old, old);
    expect(await store.prune()).toEqual([]);
    expect(listing(home)).not.toContain("lock");
  });

  test("an interrupted install leaves nothing visible and is cleaned by the next one", async () => {
    const { dir, home, store } = sandbox();
    const a = buildPackage(join(dir, "a"));
    // Remnants of a process that died half way: staging files and a
    // generation directory that never received its database.
    await store.open();
    mkdirSync(join(home, "staging", "dead", "package"), { recursive: true });
    writeFileSync(
      join(home, "staging", "dead", "endfield.sqlite.abc.tmp"),
      "half",
    );
    mkdirSync(join(home, "generations", a.snapshot));
    writeFileSync(
      join(home, "generations", a.snapshot, "endfield.sqlite.manifest.json"),
      "{}",
    );

    expect(await store.resolve()).toMatchObject({
      info: null,
      fellBackFrom: null,
    });
    expect(await store.list()).toEqual([]);

    const outcome = await store.install(localPackage(join(dir, "a")));
    expect(outcome.info.snapshot).toBe(a.snapshot);
    expect(listing(join(home, "staging"))).toEqual([]);
    expect((await store.resolve()).info?.snapshot).toBe(a.snapshot);
  });

  test("a package with an empty counted table is refused and the store keeps", async () => {
    const { dir, home, store } = sandbox();
    await store.install(localPackage(copyFixture(join(dir, "a"))));
    const before = await store.pointers();
    // Digests, identity and row counts all agree — only one counted table
    // is empty, which contract §9 makes a package the consumer refuses.
    buildPackage(join(dir, "empty"), {
      mutate: (db) => db.run("delete from sns"),
    });
    await expect(
      store.install(localPackage(join(dir, "empty"))),
    ).rejects.toThrow(/counts\.sns/);
    expect(await store.pointers()).toEqual(before);
    expect(listing(join(home, "staging"))).toEqual([]);
    expect((await store.resolve()).info?.tag).toBe(FIXTURE_TAG);
  });

  // Needs a directory that refuses writes; Windows ignores the mode bits.
  test.skipIf(process.platform === "win32")(
    "a write error names the state instead of a bare errno",
    async () => {
      const { dir } = sandbox();
      const pkg = copyFixture(join(dir, "a"));
      // A destination that cannot be written makes the pipeline fail with a
      // bare errno (EACCES here, EFBIG on a full disk); the message must say
      // what to do instead.
      mkdirSync(join(dir, "ro"), { mode: 0o500 });
      try {
        await expect(
          install(pkg, join(dir, "ro", "endfield.sqlite")),
        ).rejects.toThrow(/写入临时文件失败/);
      } finally {
        chmodSync(join(dir, "ro"), 0o700);
      }
    },
  );

  test("a package whose library lost a contract index is refused", async () => {
    const { dir, home, store } = sandbox();
    await store.install(localPackage(copyFixture(join(dir, "a"))));
    const before = await store.pointers();
    buildPackage(join(dir, "noindex"), {
      mutate: (db) => db.exec("drop index byscene"),
    });
    await expect(
      store.install(localPackage(join(dir, "noindex"))),
    ).rejects.toThrow(/缺少索引 byscene/);
    expect(await store.pointers()).toEqual(before);
    expect(listing(join(home, "staging"))).toEqual([]);
    expect((await store.resolve()).info?.tag).toBe(FIXTURE_TAG);
  });

  test("the explicit-database path refuses a library that lost an index", async () => {
    const { dir } = sandbox();
    const dest = join(dir, "explicit", "endfield.sqlite");
    await install(copyFixture(join(dir, "a")), dest);
    expect(inspectDatabase(dest).snapshot).toBe(
      fixtureManifest().snapshot,
    );
    const db = new Database(dest);
    db.exec("drop index reverseLinks");
    db.close();
    expect(() => inspectDatabase(dest)).toThrow(/缺少索引 reverseLinks/);
  });

  test("insufficient disk space stops the install before anything is written", async () => {
    const { dir, home } = sandbox();
    copyFixture(join(dir, "a"));
    const store = new GenerationStore(home, { freeBytes: async () => 1 });
    await expect(store.install(localPackage(join(dir, "a")))).rejects.toThrow(
      "磁盘空间不足",
    );
    expect(await store.pointers()).toEqual({ current: null, previous: null });
    expect(await store.list()).toEqual([]);
    expect(listing(join(home, "staging"))).toEqual([]);
  });

  test("prunes retired generations unless they are read, kept or too recent", async () => {
    const { dir, store } = sandbox();
    const p = [1, 2, 3, 4].map((n) =>
      buildPackage(join(dir, "p" + n), { selected: selectedVariant(n) }),
    );
    const install = (n: number) =>
      store.install(localPackage(join(dir, "p" + n)));
    await install(1);
    await install(2);
    await install(3);
    expect(await store.pointers()).toEqual({
      current: p[2]!.snapshot,
      previous: p[1]!.snapshot,
    });

    // Retired a moment ago: kept for a day so late readers are never cut off.
    expect(await store.prune()).toEqual([]);
    retireAgo(store.home, p[0]!.snapshot);
    expect(await store.prune()).toEqual([p[0]!.snapshot]);

    await install(4);
    expect(await store.pointers()).toEqual({
      current: p[3]!.snapshot,
      previous: p[2]!.snapshot,
    });
    retireAgo(store.home, p[1]!.snapshot);
    const second = (await store.list()).find(
      (g) => g.snapshot === p[1]!.snapshot,
    )!;
    const release = await store.lease(second);

    // A generation being read survives, as does one named in `keep`.
    expect(await store.prune()).toEqual([]);
    await release();
    expect(await store.prune([p[1]!.snapshot])).toEqual([]);
    expect(await store.prune()).toEqual([p[1]!.snapshot]);
    expect((await store.list()).map((g) => g.snapshot).sort()).toEqual(
      [p[2]!.snapshot, p[3]!.snapshot].sort(),
    );
  });
});

/** Rewrite a generation's metadata so that it left use `hours` ago. */
function retireAgo(home: string, snapshot: string, hours = 25): void {
  const path = join(home, "generations", snapshot, "meta.json");
  const meta = JSON.parse(readFileSync(path, "utf8")) as {
    installedAt: number;
  };
  writeFileSync(
    path,
    JSON.stringify({ ...meta, retiredAt: Date.now() - hours * 60 * 60_000 }),
  );
}
