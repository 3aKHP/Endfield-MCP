/**
 * Zero-network tests for `scripts/artwork-accept.ts` (`bun run accept:artwork`)
 * covering cold start (G1), incremental cross-generation reuse (G1 -> G2),
 * pure compaction (G2 -> G3), original PNG sampling, downgrade rejection,
 * symlink rejection, verified `--reading-db` projection, and CLI exit code 2.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { acceptArtworkPackage } from "../../scripts/artwork-accept.js";
import { ARTWORK_FILES, sha256Hex, type ArtworkManifest } from "../../src/artwork/contract.js";
import { READING_FILES } from "../../src/reading/contract.js";
import { copyFixture, rmTemp, tempDir } from "../reading/helpers.js";

const FIXTURES_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");
const G1_DIR = join(FIXTURES_ROOT, "g1");
const G2_DIR = join(FIXTURES_ROOT, "g2");
const G3_DIR = join(FIXTURES_ROOT, "g3");
const SCRIPT_PATH = join(import.meta.dir, "..", "..", "scripts", "artwork-accept.ts");

const temps: string[] = [];
const freshDir = (prefix = "ef-accept-test-"): string => {
  const d = tempDir(prefix);
  temps.push(d);
  return d;
};
afterEach(() => {
  while (temps.length > 0) rmTemp(temps.pop()!);
});

const manifestShaOf = (dir: string): string =>
  sha256Hex(readFileSync(join(dir, ARTWORK_FILES.manifest)));

const manifestOf = (dir: string): ArtworkManifest =>
  JSON.parse(readFileSync(join(dir, ARTWORK_FILES.manifest), "utf8")) as ArtworkManifest;

describe("consumer artwork acceptance gate (accept:artwork)", () => {
  it("passes cold-start initial release G1 with --no-baseline and --include-original", async () => {
    const report = await acceptArtworkPackage({
      candidateDir: G1_DIR,
      noBaseline: true,
      includeOriginal: true,
    });
    expect(report.ok).toBe(true);
    expect(report.problems).toEqual([]);
    expect(report.baselineTag).toBeNull();
    expect(report.baselineManifestSha256).toBeNull();
    expect(report.manifestSha256).toBe(manifestShaOf(G1_DIR));
    expect(report.counts.artworks).toBeGreaterThan(0);
    // 3 groups with >=1 artwork sampled across large, preview, original
    expect(report.sampledGet).toBeGreaterThanOrEqual(9);
  }, 30_000);

  it("passes incremental G1 -> G2 with cross-generation CAS reuse", async () => {
    const report = await acceptArtworkPackage({
      candidateDir: G2_DIR,
      baselineDir: G1_DIR,
    });
    expect(report.ok).toBe(true);
    expect(report.problems).toEqual([]);
    expect(report.baselineTag).toBe("artwork-initial_1000-1_main_1000-1-r1");
    expect(report.baselineManifestSha256).toBe(manifestShaOf(G1_DIR));
    expect(report.importOutcome.baselineImported).toBe(true);
    expect(report.importOutcome.objectsReusedFromCas).toBeGreaterThan(0);
    expect(report.sampledGet).toBeGreaterThanOrEqual(6);
  }, 30_000);

  it("passes compaction G2 -> G3 using extraPartsDirs for G1 historical parts", async () => {
    const report = await acceptArtworkPackage({
      candidateDir: G3_DIR,
      baselineDir: G2_DIR,
      partsDirs: [G1_DIR],
    });
    expect(report.ok).toBe(true);
    expect(report.problems).toEqual([]);
    expect(report.baselineTag).toBe("artwork-initial_1000-2_main_1000-2-r1");
    expect(report.baselineManifestSha256).toBe(manifestShaOf(G2_DIR));
    expect(report.importOutcome.baselineImported).toBe(true);
    expect(report.importOutcome.objectsWritten).toBe(0);
    expect(report.importOutcome.objectsReusedFromCas).toBeGreaterThan(0);
  }, 30_000);

  it("fails on baseline digest mismatch and on downgrade / duplicate tag", async () => {
    const badDigest = await acceptArtworkPackage({
      candidateDir: G2_DIR,
      baselineTag: "artwork-initial_1000-1_main_1000-1-r1",
      baselineManifestSha256: "0".repeat(64),
      partsDirs: [G1_DIR],
    });
    expect(badDigest.ok).toBe(false);
    expect(badDigest.problems.some((p) => p.includes("baselineManifestSha256"))).toBe(true);

    const downgrade = await acceptArtworkPackage({
      candidateDir: G1_DIR,
      baselineDir: G2_DIR,
      partsDirs: [G1_DIR],
    });
    expect(downgrade.ok).toBe(false);
    expect(downgrade.problems.some((p) => p.includes("禁止降级"))).toBe(true);
  }, 30_000);

  it("verifies pairingStatus=verified and ef_character(section=basic) JSON projection with --reading-db", async () => {
    const dir = freshDir("ef-accept-pair-");
    const dbPath = join(dir, "reading.sqlite");
    const g1Manifest = manifestOf(G1_DIR);
    // Build a synthetic reading DB whose provenance.indexes and CharacterTable match G1 fixture
    const fixturePkg = copyFixture(join(dir, "fixture-pkg"));
    writeFileSync(dbPath, gunzipSync(readFileSync(join(fixturePkg, READING_FILES.gzip))));
    const db = new Database(dbPath);
    try {
      db.run("UPDATE provenance SET indexes = ?", [
        JSON.stringify(g1Manifest.readingPairing.indexDigests),
      ]);
      const charRow = db
        .query("SELECT data FROM resources WHERE path = 'tables/CharacterTable.json'")
        .get() as { data: string } | null;
      const chars = charRow?.data ? (JSON.parse(charRow.data) as Record<string, unknown>) : {};
      chars["chr_0001_alpha"] = {
        charId: "chr_0001_alpha",
        name: { id: "char_alpha_name" },
        engName: "Alpha",
      };
      db.run("INSERT OR REPLACE INTO resources (path, data) VALUES ('tables/CharacterTable.json', ?)", [
        JSON.stringify(chars),
      ]);
      db.run("INSERT OR REPLACE INTO words (lang, k, body) VALUES (?, ?, ?)", [
        "CN",
        "char_alpha_name",
        "测试干员甲",
      ]);
    } finally {
      db.close();
    }

    const report = await acceptArtworkPackage({
      candidateDir: G1_DIR,
      noBaseline: true,
      readingDb: dbPath,
    });
    expect(report.ok).toBe(true);
    expect(report.problems).toEqual([]);
    expect(report.pairingStatus).toBe("verified");
    expect(report.projectionChecked).toBe(true);
  }, 30_000);

  it("rejects symlinks inside package dirs and returns exit code 2 on CLI usage errors", async () => {
    const dir = freshDir("ef-accept-sym-");
    const fakePkg = join(dir, "pkg");
    mkdirSync(fakePkg, { recursive: true });
    for (const file of readdirSync(G1_DIR)) {
      if (file === ARTWORK_FILES.manifest) {
        symlinkSync(join(G1_DIR, file), join(fakePkg, file));
      } else {
        copyFileSync(join(G1_DIR, file), join(fakePkg, file));
      }
    }
    await expect(
      acceptArtworkPackage({ candidateDir: fakePkg, noBaseline: true }),
    ).rejects.toThrow(/符号链接/);

    const proc1 = Bun.spawnSync([process.execPath, SCRIPT_PATH, G1_DIR, "--no-baseline", "--baseline-dir", G1_DIR], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc1.exitCode).toBe(2);

    const proc2 = Bun.spawnSync([process.execPath, SCRIPT_PATH, G1_DIR, "--baseline-dir", "--no-baseline"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc2.exitCode).toBe(2);
  }, 30_000);
});
