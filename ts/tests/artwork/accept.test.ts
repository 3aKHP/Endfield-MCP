/**
 * Zero-network tests for `scripts/artwork-accept.ts` (`bun run accept:artwork`)
 * covering cold start (G1), incremental cross-generation reuse (G1 -> G2),
 * pure compaction (G2 -> G3), and baseline digest mismatch rejection.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { acceptArtworkPackage } from "../../scripts/artwork-accept.js";
import { ARTWORK_FILES, sha256Hex } from "../../src/artwork/contract.js";

const FIXTURES_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");
const G1_DIR = join(FIXTURES_ROOT, "g1");
const G2_DIR = join(FIXTURES_ROOT, "g2");
const G3_DIR = join(FIXTURES_ROOT, "g3");

const manifestShaOf = (dir: string): string =>
  sha256Hex(readFileSync(join(dir, ARTWORK_FILES.manifest)));

describe("consumer artwork acceptance gate (accept:artwork)", () => {
  it("passes cold-start initial release G1 with --no-baseline", async () => {
    const report = await acceptArtworkPackage({
      candidateDir: G1_DIR,
      noBaseline: true,
    });
    expect(report.ok).toBe(true);
    expect(report.problems).toEqual([]);
    expect(report.baselineTag).toBeNull();
    expect(report.baselineManifestSha256).toBeNull();
    expect(report.manifestSha256).toBe(manifestShaOf(G1_DIR));
    expect(report.counts.artworks).toBeGreaterThan(0);
    expect(report.sampledGet).toBeGreaterThanOrEqual(6);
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

  it("fails when baseline digest does not match candidate coverage.diff", async () => {
    const report = await acceptArtworkPackage({
      candidateDir: G2_DIR,
      baselineTag: "artwork-initial_1000-1_main_1000-1-r1",
      baselineManifestSha256: "0".repeat(64),
      partsDirs: [G1_DIR],
    });
    expect(report.ok).toBe(false);
    expect(report.problems.some((p) => p.includes("baselineManifestSha256"))).toBe(true);
  }, 30_000);
});
