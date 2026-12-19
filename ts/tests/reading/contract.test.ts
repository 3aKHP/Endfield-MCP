import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  READING_SCHEMA,
  deriveSnapshot,
  selectedFingerprint,
} from "../../src/reading/contract.js";
import {
  parseReadingTag,
  rankResVersion,
  readingTag,
  selectReadingRelease,
} from "../../src/reading/discovery.js";
import { discardTemporary, install, verifyManifest } from "../../src/reading/install.js";
import { rmTemp } from "./helpers.js";

// Cross-repository contract test for efdp-reading/v1. The fixture under
// tests/fixtures/reading is byte-identical to the copy kept by the producer.
const FIXTURE = join(import.meta.dir, "..", "fixtures", "reading");
const FILES = [
  "endfield.sqlite.manifest.json",
  "endfield.sqlite.coverage.json",
  "endfield.sqlite.gz",
] as const;
const BODY = "合成正文：契约夹具样本";
const KEY = "t_fixture_body";
const ZERO = "0".repeat(64);

interface Asset {
  bytes: number;
  sha256: string;
}
interface Manifest {
  schema: string;
  rules: number;
  region: string;
  versions: Record<string, string>;
  inputs: { selected: string; indexes: Record<string, string> };
  revision: number;
  snapshot: string;
  producer: { name: string; version: string; commit: string | null };
  database: Asset;
  gzip: Asset;
  coverage: Asset;
}
interface Coverage {
  counts: Record<string, number>;
  [k: string]: unknown;
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const asset = (b: Buffer): Asset => ({ bytes: b.length, sha256: sha(b) });
const fixtureManifest = (): Manifest =>
  JSON.parse(readFileSync(join(FIXTURE, FILES[0]), "utf8"));

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ef-reading-contract-"));
}

/** Copy the three-piece set into a fresh directory, then let `mutate` alter it. */
let packages = 0;
function packageDir(
  dir: string,
  mutate?: (files: Record<(typeof FILES)[number], Buffer>, m: Manifest) => void,
): string {
  const out = join(dir, `package-${++packages}`);
  mkdirSync(out);
  for (const f of FILES) copyFileSync(join(FIXTURE, f), join(out, f));
  if (mutate) {
    const files = Object.fromEntries(
      FILES.map((f) => [f, readFileSync(join(out, f))]),
    ) as Record<(typeof FILES)[number], Buffer>;
    const m = JSON.parse(files[FILES[0]].toString("utf8")) as Manifest;
    mutate(files, m);
    writeFileSync(join(out, FILES[0]), JSON.stringify(m, null, 2));
    for (const f of FILES.slice(1)) writeFileSync(join(out, f), files[f]);
  }
  return out;
}

/** Rebuild a package around an altered database so that only structure can fail. */
function withDatabase(
  dir: string,
  alter: (db: Database, coverage: Coverage) => void,
  m?: (manifest: Manifest) => void,
): string {
  const plain = gunzipSync(readFileSync(join(FIXTURE, FILES[2])));
  const work = join(dir, "db");
  mkdirSync(work);
  const path = join(work, "endfield.sqlite");
  writeFileSync(path, plain);
  const db = new Database(path);
  const coverage = JSON.parse(
    readFileSync(join(FIXTURE, FILES[1]), "utf8"),
  ) as Coverage;
  alter(db, coverage);
  db.close();
  const gz = gzipSync(readFileSync(path));
  const coverageText = Buffer.from(JSON.stringify(coverage));
  return packageDir(dir, (files, manifest) => {
    // Digests stay truthful for the altered package: only structure can fail.
    manifest.database = asset(readFileSync(path));
    manifest.gzip = asset(gz);
    manifest.coverage = asset(coverageText);
    files[FILES[1]] = coverageText;
    files[FILES[2]] = gz;
    m?.(manifest);
  });
}

describe("reading contract: identity", () => {
  // Published with the fixture: the selected inputs it was derived from.
  const SELECTED = [
    ["775A31D1", "Data/Json/MissionRuntimeAsset/m_fixture.json", 64],
    ["42A8FCA6", "Data/TableCfg/I18nTextTable_CN.bytes", 128],
    ["42A8FCA6", "Data/TableCfg/CharacterTable.bytes", 96],
    ["D6E622F7", "Data/ExtendData/Main/StringPathHash.bin", 32],
    ["1CDDBF1F", "Data/Bundles/Windows/manifest.hgmmap", 16],
    ["7064D8E2", "Data/Bundles/Windows/main/000000000000000000000000.ab", 256],
    ["0CE8FA57", "Data/Bundles/Windows/initial/000000000000000000000001.ab", 128],
  ] as const;

  test("snapshot and selected fingerprint follow the contract", () => {
    const m = fixtureManifest();
    const entries = SELECTED.map(([group, name, length], i) => ({
      group,
      name,
      length,
      md5: createHash("md5").update("fixture-" + i).digest("hex").toUpperCase(),
    }));
    expect(selectedFingerprint(entries.slice().reverse())).toBe(m.inputs.selected);
    expect(deriveSnapshot(m)).toBe(m.snapshot);
    expect(READING_SCHEMA).toBe("efdp-reading/v1");
  });
});

describe("reading contract: install", () => {
  test("installs the shared fixture and reads the same body and origin", async () => {
    const dir = tempDir();
    try {
      const dest = join(dir, "generations", "active", "endfield.sqlite");
      const m = await install(packageDir(dir), dest);
      expect(m.snapshot).toBe(fixtureManifest().snapshot);
      const db = new Database(dest, { readonly: true });
      try {
        expect(db.query("pragma user_version").get()).toEqual({ user_version: 1 });
        expect(
          db.query("select body from words where lang='CN' and k=?").get(KEY),
        ).toEqual({ body: BODY });
        expect(
          db
            .query(
              "select kind,src,scene,actor,seq from origin where k=? order by src",
            )
            .all(KEY),
        ).toEqual([
          {
            kind: "dlg",
            src: "DialogTextTable/dlg_fixture_1_1",
            scene: "dlg_fixture_1",
            actor: "测试员",
            seq: 0,
          },
        ]);
        // A key with no known reference stays searchable.
        expect(
          db
            .query("select body from words where lang='CN' and k=?")
            .get("t_fixture_unlinked"),
        ).toEqual({ body: "合成未关联键" });
        expect(db.query("select body from words where lang=? and k=?").get("EN", KEY)).toEqual({
          body: "Synthetic body: contract fixture sample",
        });
      } finally {
        db.close();
      }
      expect(readdirSync(join(dir, "generations", "active"))).toEqual(["endfield.sqlite"]);
    } finally {
      rmTemp(dir);
    }
  });

  // On Windows unlinking the directory reads as a lock and is retried in full.
  test(
    "a failing cleanup never rejects and is only reported",
    async () => {
      const dir = tempDir();
      try {
        // Unlinking a directory always fails (EISDIR or EPERM), on every
        // platform, the way a stuck handle or a scanning antivirus can.
        await expect(discardTemporary(dir)).resolves.toBeUndefined();
        // The expected case after a successful rename is simply gone.
        await expect(
          discardTemporary(join(dir, "never-created.tmp")),
        ).resolves.toBeUndefined();
      } finally {
        rmTemp(dir);
      }
    },
    30_000,
  );

  test("every rejection keeps the previous database readable", async () => {
    const dir = tempDir();
    try {
      const holder = join(dir, "holder");
      mkdirSync(holder);
      const dest = join(holder, "endfield.sqlite");
      await install(packageDir(dir), dest);
      const before = readFileSync(dest);
      const cases: Array<[string, string, RegExp | undefined]> = [
        ["unknown schema", packageDir(dir, (_f, m) => { m.schema = "efdp-reading/v2"; }), /schema/i],
        ["unsupported rules", packageDir(dir, (_f, m) => { m.rules = 99; }), /rules/i],
        ["crossed package", packageDir(dir, (f) => { f[FILES[2]] = gzipSync("another package"); }), undefined],
        ["missing table", withDatabase(dir, (db, c) => { db.exec("drop table graph"); c.counts.graph = 0; }), /graph/],
        ["digest mismatch", packageDir(dir, (_f, m) => { m.gzip.sha256 = ZERO; }), undefined],
        ["truncated", packageDir(dir, (f) => { f[FILES[2]] = f[FILES[2]].subarray(0, 1800); }), undefined],
        ["snapshot mismatch", packageDir(dir, (_f, m) => { m.snapshot = ZERO; }), undefined],
        ["foreign identity", packageDir(dir, (_f, m) => { m.inputs.selected = ZERO; m.snapshot = deriveSnapshot(m); }), undefined],
        ["crossed coverage", packageDir(dir, (f) => { f[FILES[1]] = Buffer.from("{}"); }), undefined],
      ];
      for (const [label, source, message] of cases) {
        const attempt = install(source, dest);
        if (message) await expect(attempt, label).rejects.toThrow(message);
        else await expect(attempt, label).rejects.toThrow();
        expect(readFileSync(dest).equals(before), label).toBe(true);
        expect(readdirSync(holder), label).toEqual(["endfield.sqlite"]);
      }
      const db = new Database(dest, { readonly: true });
      try {
        expect(db.query("select body from words where lang='CN' and k=?").get(KEY)).toEqual({ body: BODY });
      } finally {
        db.close();
      }
    } finally {
      rmTemp(dir);
    }
  });

  test("verifyManifest rejects malformed manifests before any download", () => {
    const m = fixtureManifest();
    expect(verifyManifest(m).snapshot).toBe(m.snapshot);
    for (const bad of [
      null,
      {},
      { ...m, schema: "efdp-reading/v2" },
      { ...m, rules: 0 },
      { ...m, rules: 99 },
      { ...m, gzip: { ...m.gzip, sha256: "abc" } },
      { ...m, gzip: { ...m.gzip, bytes: -1 } },
      { ...m, coverage: { ...m.coverage, bytes: 2 ** 20 + 1 } },
      { ...m, gzip: { ...m.gzip, bytes: 2 ** 30 + 1 } },
      { ...m, database: { ...m.database, bytes: 2 ** 32 + 1 } },
      { ...m, revision: 0 },
    ]) {
      expect(() => verifyManifest(bad)).toThrow();
    }
    // The documented limits are inclusive.
    expect(verifyManifest({ ...m, gzip: { ...m.gzip, bytes: 2 ** 30 } })).toBeTruthy();
    expect(verifyManifest({ ...m, database: { ...m.database, bytes: 2 ** 32 } })).toBeTruthy();
    expect(verifyManifest({ ...m, coverage: { ...m.coverage, bytes: 2 ** 20 } })).toBeTruthy();
  });
});

describe("reading contract: discovery", () => {
  interface Release {
    tag: string;
    draft: boolean;
    prerelease: boolean;
  }
  const rel = (tag: string, extra: Partial<Release> = {}): Release => ({
    tag,
    draft: false,
    prerelease: false,
    ...extra,
  });
  const pick = (releases: Release[], current: { res: string; revision: number } | null = null) =>
    selectReadingRelease(releases, current).chosen?.tag ?? null;

  test("tag and version helpers", () => {
    expect(READING_SCHEMA).toBe("efdp-reading/v1");
    expect(parseReadingTag("reading-initial_12641590-7_main_12641590-7-r1")).toEqual({
      res: "initial_12641590-7_main_12641590-7",
      revision: 1,
    });
    expect(parseReadingTag("reading-x-r5-r3")).toEqual({ res: "x-r5", revision: 3 });
    expect(parseReadingTag("data-initial_1_main_1")).toBeNull();
    expect(parseReadingTag("reading-a-r0")).toBeNull();
    expect(parseReadingTag("reading-a")).toBeNull();
    expect(readingTag("initial_9-1_main_10-0", 7)).toBe("reading-initial_9-1_main_10-0-r7");
    expect(readingTag("a/b c", 1)).toBe("reading-a_b_c-r1");
    // Versions compare as numeric tuples: a_9-1 sorts below a_10-0 although
    // its second number is larger, and a shorter prefix sorts below a longer one.
    const lower = (x: string, y: string) => {
      const a = rankResVersion(x)!;
      const b = rankResVersion(y)!;
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const d = (a[i] ?? -1) - (b[i] ?? -1);
        if (d !== 0) return d < 0;
      }
      return false;
    };
    expect(rankResVersion("a_9-1")).toEqual([9, 1]);
    expect(lower("a_9-1", "a_10-0")).toBe(true);
    expect(lower("a_10-0", "a_9-1")).toBe(false);
    expect(lower("a_1", "a_1-2")).toBe(true);
    expect(rankResVersion("a_b")).toBeNull();
  });

  test("numeric revisions and unordered pages", () => {
    const page = (tags: string[]) => tags.map((t) => rel(t));
    const pages = [
      page(["reading-a_1-r9", "reading-b_2-r1"]),
      page(["reading-a_1-r10", "reading-b_2-r10"]),
      page(["reading-a_1-r2", "reading-b_2-r3"]),
    ];
    const all = pages.flat();
    expect(pick(all)).toBe("reading-b_2-r10");
    expect(pick(all.slice().reverse())).toBe("reading-b_2-r10");
    expect(pick(all, { res: "b_2", revision: 10 })).toBeNull();
    expect(pick(all, { res: "b_2", revision: 3 })).toBe("reading-b_2-r10");
  });

  test("a later republication of an older version never wins", () => {
    expect(pick([rel("reading-a_9-r4"), rel("reading-a_10-r1")])).toBe("reading-a_10-r1");
    expect(pick([rel("reading-a_10-r1"), rel("reading-a_9-r4")])).toBe("reading-a_10-r1");
    // Downgrade inside the same version is not an update.
    expect(pick([rel("reading-a_10-r1")], { res: "a_10", revision: 2 })).toBeNull();
  });

  test("drafts, prereleases, foreign tags and incomparable versions are skipped", () => {
    const releases = [
      rel("reading-a_10-r1"),
      rel("reading-a_11-r1", { draft: true }),
      rel("reading-a_12-r1", { prerelease: true }),
      rel("data-a_13"),
      rel("reading-unknown-r5"),
    ];
    const result = selectReadingRelease(releases, null);
    expect(result.chosen?.tag).toBe("reading-a_10-r1");
    expect(result.skipped.map((s) => s.tag).sort()).toEqual([
      "data-a_13",
      "reading-a_11-r1",
      "reading-a_12-r1",
      "reading-unknown-r5",
    ]);
    expect(selectReadingRelease([rel("reading-unknown-r5")], null).chosen).toBeNull();
  });

  test("a pinned generation stops automatic updates", () => {
    const releases = [rel("reading-a_10-r1"), rel("reading-a_11-r1")];
    const pin = { res: "a_10", revision: 1 };
    expect(selectReadingRelease(releases, pin, { pin }).chosen).toBeNull();
    expect(selectReadingRelease(releases, null, { pin }).chosen?.tag).toBe("reading-a_10-r1");
  });
});
