/**
 * Helpers for reading tests. They derive valid packages from the shared
 * synthetic fixture, changing only identity fields, so every test stays free
 * of game text and of the network.
 */

import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type RmSyncOptions,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  FIRST_RELEASE,
  type FirstReleaseAnchor,
} from "../../src/reading/anchor.js";
import {
  COUNTED_TABLES,
  READING_FILES,
  READING_SCHEMA,
  deriveSnapshot,
  type CountedTable,
  type ReadingManifest,
} from "../../src/reading/contract.js";
import { withFsRetrySync } from "../../src/reading/fsRetry.js";
import { install } from "../../src/reading/install.js";
import { SnapshotReader } from "../../src/reading/reader.js";

export const FIXTURE = join(import.meta.dir, "..", "fixtures", "reading");
export const ZERO = "0".repeat(64);
export const FIXTURE_TAG = "reading-fixture_1_main_1-r1";

/** Selected inputs the fixture was derived from (contract §11). */
export const FIXTURE_SELECTED: Array<[string, string, number]> = [
  ["775A31D1", "Data/Json/MissionRuntimeAsset/m_fixture.json", 64],
  ["42A8FCA6", "Data/TableCfg/I18nTextTable_CN.bytes", 128],
  ["42A8FCA6", "Data/TableCfg/CharacterTable.bytes", 96],
  ["D6E622F7", "Data/ExtendData/Main/StringPathHash.bin", 32],
  ["1CDDBF1F", "Data/Bundles/Windows/manifest.hgmmap", 16],
  ["7064D8E2", "Data/Bundles/Windows/main/000000000000000000000000.ab", 256],
  ["0CE8FA57", "Data/Bundles/Windows/initial/000000000000000000000001.ab", 128],
];

export const sha256 = (b: Buffer | string): string =>
  createHash("sha256").update(b).digest("hex");
export const md5 = (n: number): string =>
  createHash("md5")
    .update("fixture-" + n)
    .digest("hex")
    .toUpperCase();
export const asset = (b: Buffer): { bytes: number; sha256: string } => ({
  bytes: b.length,
  sha256: sha256(b),
});

export function fixtureManifest(): ReadingManifest {
  return JSON.parse(
    readFileSync(join(FIXTURE, READING_FILES.manifest), "utf8"),
  );
}

/** Anchor values a test can apply to `FIRST_RELEASE` for its duration. */
type AnchorValues = Pick<FirstReleaseAnchor, "tag" | "manifestSha256">;

/** The anchor values of the committed, unfilled first release. */
export const ANCHOR_EMPTY: AnchorValues = { tag: null, manifestSha256: null };

/** The anchor values of the shared fixture release. */
export const ANCHOR_FIXTURE: AnchorValues = {
  tag: FIXTURE_TAG,
  manifestSha256: sha256(readFileSync(join(FIXTURE, READING_FILES.manifest))),
};

/**
 * Apply the given tag and manifest digest to `FIRST_RELEASE` for the
 * duration of a test, whichever anchor state is committed. Returns the
 * function that restores the committed values; call it in a `finally`, so a
 * failing assertion cannot leak the values into later tests.
 */
export function useAnchor(values: AnchorValues): () => void {
  const saved = { ...FIRST_RELEASE };
  FIRST_RELEASE.tag = values.tag;
  FIRST_RELEASE.manifestSha256 = values.manifestSha256;
  return () => Object.assign(FIRST_RELEASE, saved);
}

export function tempDir(prefix = "ef-reading-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Remove a test's temporary path. On Windows the removal is retried while a
 * leftover handle (a virus scanner, a database whose close is still pending)
 * holds the path, and a final failure is tolerated: a leftover temporary
 * directory is harmless there and must not fail a test that passed. On other
 * platforms this is exactly `rmSync(path, options)`.
 */
export function rmTemp(path: string, options: RmSyncOptions = {}): void {
  try {
    // Below Bun's five-second hook timeout, so a path that stays locked can
    // never fail the hook of a test that passed.
    withFsRetrySync(
      () => rmSync(path, { recursive: true, force: true, ...options }),
      { budgetMs: 3_000 },
    );
  } catch (err) {
    if (process.platform !== "win32") throw err;
    // The note names the entries that stayed locked.
    const locked = lockedEntries(path);
    console.error(
      `rmTemp: leaving a locked path behind (${path}): ${locked.join(", ") || (err instanceof Error ? err.message : String(err))}`,
    );
  }
}

/** Windows diagnosis: the files under `path` that still refuse removal. */
function lockedEntries(path: string): string[] {
  const locked: string[] = [];
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const entry = join(dir, name);
      let directory = false;
      try {
        directory = statSync(entry).isDirectory();
      } catch {
        continue;
      }
      if (directory) walk(entry);
      else {
        try {
          unlinkSync(entry);
        } catch {
          locked.push(relative(path, entry));
        }
      }
    }
  };
  walk(path);
  return locked;
}

/** Copy the shared fixture into a fresh package directory. */
export function copyFixture(dir: string): string {
  mkdirSync(dir, { recursive: true });
  for (const name of [
    READING_FILES.manifest,
    READING_FILES.coverage,
    READING_FILES.gzip,
  ]) {
    copyFileSync(join(FIXTURE, name), join(dir, name));
  }
  return dir;
}

/** A selected fingerprint that differs from the fixture's by one input. */
export function selectedVariant(n: number): string {
  const lines = FIXTURE_SELECTED.map(([group, name, length], i) => {
    const digest =
      i === 0
        ? (md5(i).slice(0, -2) + n.toString(16).padStart(2, "0")).toUpperCase()
        : md5(i);
    return `${group} ${name} ${digest} ${length}\n`;
  });
  return sha256(lines.sort().join(""));
}

export interface PackageOptions {
  /** Selected fingerprint; defaults to the fixture's. */
  selected?: string;
  revision?: number;
  res?: string;
  /** Applied to a working copy of the fixture database; `snapshot` is the identity the package will carry. */
  mutate?: (db: Database, snapshot: string) => void;
}

/**
 * Write a valid package with a generation of its own. Counts, coverage,
 * identity and digests are recomputed, so only what `mutate` breaks can fail.
 */
export function buildPackage(
  dir: string,
  options: PackageOptions = {},
): ReadingManifest {
  const base = fixtureManifest();
  const work = join(tmpdir(), `ef-reading-work-${randomUUID()}.sqlite`);
  writeFileSync(
    work,
    gunzipSync(readFileSync(join(FIXTURE, READING_FILES.gzip))),
  );
  const db = new Database(work);
  try {
    const selected = options.selected ?? base.inputs.selected;
    const revision = options.revision ?? base.revision;
    const snapshot = deriveSnapshot({
      rules: base.rules,
      region: base.region,
      selected,
    });
    options.mutate?.(db, snapshot);
    db.run("update snapshot set id=?", [snapshot]);
    db.run("update provenance set selected=?", [selected]);
    const counts = Object.fromEntries(
      COUNTED_TABLES.map((t) => [
        t,
        (db.query(`select count(*) n from ${t}`).get() as { n: number }).n,
      ]),
    ) as Record<CountedTable, number>;
    const locales = db
      .query("select lang,count(*) n from words group by lang order by lang")
      .all();
    db.close();
    const plain = readFileSync(work);
    const gz = gzipSync(plain);
    const coverage = Buffer.from(
      JSON.stringify({
        schema: READING_SCHEMA,
        snapshot,
        rules: base.rules,
        region: base.region,
        selected,
        counts,
        locales,
        levels: { level: 1, ok: 0 },
      }),
    );
    const manifest: ReadingManifest = {
      ...base,
      versions: { ...base.versions, res: options.res ?? base.versions.res },
      inputs: { selected, indexes: base.inputs.indexes },
      revision,
      snapshot,
      database: asset(plain),
      gzip: asset(gz),
      coverage: asset(coverage),
    };
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, READING_FILES.manifest),
      JSON.stringify(manifest, null, 2),
    );
    writeFileSync(join(dir, READING_FILES.coverage), coverage);
    writeFileSync(join(dir, READING_FILES.gzip), gz);
    return manifest;
  } finally {
    db.close();
    rmTemp(work);
  }
}

export function readPackage(dir: string): Record<string, Buffer> {
  return Object.fromEntries(
    [READING_FILES.manifest, READING_FILES.coverage, READING_FILES.gzip].map(
      (name) => [name, readFileSync(join(dir, name))],
    ),
  );
}

/** Read a file as text, or `null` when it does not exist. */
export function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Rewrite a generation's metadata so that it left use `hours` ago. */
export function retireAgo(home: string, snapshot: string, hours = 25): void {
  const path = join(home, "generations", snapshot, "meta.json");
  const meta = JSON.parse(readFileSync(path, "utf8")) as {
    installedAt: number;
  };
  writeFileSync(
    path,
    JSON.stringify({ ...meta, retiredAt: Date.now() - hours * 60 * 60_000 }),
  );
}

/**
 * An in-process stand-in for the release host: lists the given packages as
 * releases and serves their files. Nothing reaches a network.
 */
export function offlineReleases(packages: Record<string, string> = {}): {
  calls: string[];
  fetcher: typeof fetch;
} {
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (url.hostname === "api.github.com") {
      const all = Object.entries(packages).map(([tag, dir]) => ({
        tag_name: tag,
        draft: false,
        prerelease: false,
        assets: Object.entries(readPackage(dir)).map(([name, bytes]) => ({
          name,
          size: bytes.length,
          browser_download_url: `https://github.example/r/releases/download/${encodeURIComponent(tag)}/${name}`,
        })),
      }));
      return new Response(JSON.stringify(all));
    }
    const parts = url.pathname.split("/");
    const dir = packages[decodeURIComponent(parts.at(-2)!)];
    const file = dir ? readPackage(dir)[parts.at(-1)!] : undefined;
    return file ? new Response(file) : new Response("missing", { status: 404 });
  }) as typeof fetch;
  return { calls, fetcher };
}

/** Run `run` while collecting everything the process writes to stderr. */
export async function captureStderr(
  run: (output: () => string) => Promise<void>,
): Promise<string> {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await run(() => lines.join(""));
  } finally {
    process.stderr.write = original;
  }
  return lines.join("");
}

/** Swap the given environment variables for the duration of a test file. */
export function envSandbox(keys: string[]): {
  beforeEach(): void;
  afterEach(): void;
} {
  const saved: Record<string, string | undefined> = {};
  return {
    beforeEach() {
      for (const k of keys) {
        saved[k] = process.env[k];
        delete process.env[k];
      }
    },
    afterEach() {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    },
  };
}

/**
 * Build a package with the given content, install it through the production
 * installer into a private directory and open it. Returns the reader and
 * everything needed to clean up.
 */
export async function openPackage(
  dir: string,
  options: PackageOptions,
): Promise<{
  reader: SnapshotReader;
  snapshot: string;
  manifest: ReadingManifest;
}> {
  const manifest = buildPackage(join(dir, "package"), options);
  const database = join(dir, "installed", "endfield.sqlite");
  await install(join(dir, "package"), database);
  return {
    reader: SnapshotReader.open(database),
    snapshot: manifest.snapshot,
    manifest,
  };
}
