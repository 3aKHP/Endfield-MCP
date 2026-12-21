import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  ARTWORK_FILES,
  ARTWORK_SCHEMA,
  ARTWORK_VARIANTS,
  ArtworkContractError,
  artworkTag,
  canonicalJson,
  compareArtworkResVersion,
  deriveGeneration,
  parseArtworkCoverage,
  parseArtworkIndex,
  parseArtworkManifest,
  parseArtworkTag,
  selectedArtworkFingerprint,
  sha256Hex,
  sliceVerifiedMember,
  validateArtworkPackage,
  verifyStoreZip,
  type ArtworkCoverage,
  type ArtworkIndex,
  type ArtworkManifest,
} from "../../src/artwork/contract.js";

const FIXTURE_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");

function loadGen(name: "g1" | "g2" | "g3"): {
  dir: string;
  tag: string;
  manifest: ArtworkManifest;
  index: ArtworkIndex;
  coverage: ArtworkCoverage;
} {
  const dir = join(FIXTURE_ROOT, name);
  const manifestRaw = readFileSync(join(dir, ARTWORK_FILES.manifest));
  const indexGzRaw = readFileSync(join(dir, ARTWORK_FILES.indexGzip));
  const coverageRaw = readFileSync(join(dir, ARTWORK_FILES.coverage));
  const indexRaw = gunzipSync(indexGzRaw);

  const manifest = parseArtworkManifest(JSON.parse(manifestRaw.toString("utf8")));
  const index = parseArtworkIndex(JSON.parse(indexRaw.toString("utf8")));
  const coverage = parseArtworkCoverage(JSON.parse(coverageRaw.toString("utf8")));

  expect(manifest.index.gzipBytes).toBe(indexGzRaw.length);
  expect(manifest.index.gzipSha256).toBe(sha256Hex(indexGzRaw));
  expect(manifest.index.bytes).toBe(indexRaw.length);
  expect(manifest.index.sha256).toBe(sha256Hex(indexRaw));
  expect(manifest.coverage.bytes).toBe(coverageRaw.length);
  expect(manifest.coverage.sha256).toBe(sha256Hex(coverageRaw));

  validateArtworkPackage(manifest, index, coverage);
  return {
    dir,
    tag: artworkTag(manifest.versions.res, manifest.revision),
    manifest,
    index,
    coverage,
  };
}

function resolvePartBytes(
  part: { releaseTag: string; asset: string },
  tagDirs: Map<string, string>,
): Uint8Array {
  const dir = tagDirs.get(part.releaseTag);
  if (!dir) throw new Error(`missing fixture dir for ${part.releaseTag}`);
  return readFileSync(join(dir, part.asset));
}

describe("artwork consumer contract: canonicalJson & tags", () => {
  test("canonicalJson and tag parsing match producer contract", () => {
    expect(ARTWORK_SCHEMA).toBe("efdp-artwork/v1");
    expect(canonicalJson({ b: 1, a: -0, c: undefined, A: "ok" })).toBe('{"A":"ok","a":0,"b":1}');
    expect(() => canonicalJson(Number.NaN)).toThrow();
    expect(artworkTag("initial_12641590-7_main_12641590-7", 1)).toBe(
      "artwork-initial_12641590-7_main_12641590-7-r1",
    );
    expect(parseArtworkTag("artwork-x-r5-r3")).toEqual({ res: "x-r5", revision: 3 });
    expect(parseArtworkTag("artwork-x-r0")).toBeNull();
    expect(parseArtworkTag("reading-x-r1")).toBeNull();
    expect(compareArtworkResVersion("initial_1000-1", "initial_1000-2")).toBe(-1);
    expect(compareArtworkResVersion("a_1", "a_1-0")).toBe(-1);
    expect(
      selectedArtworkFingerprint([
        { group: "B", name: "2", md5: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", length: 2 },
        { group: "A", name: "1", md5: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", length: 1 },
      ]),
    ).toBe(
      selectedArtworkFingerprint([
        { group: "A", name: "1", md5: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB", length: 1 },
        { group: "B", name: "2", md5: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", length: 2 },
      ]),
    );
  });
});

describe("artwork consumer contract: G1 / G2 / G3 multi-gen lifecycle", () => {
  test("verifies G1, upgrades to G2 without writing dead historical members, and compacts to G3 with zero downloads", () => {
    const g1 = loadGen("g1");
    const g2 = loadGen("g2");
    const g3 = loadGen("g3");
    const tagDirs = new Map<string, string>([
      [g1.tag, g1.dir],
      [g2.tag, g2.dir],
      [g3.tag, g3.dir],
    ]);

    // 1. Fresh install into empty CAS from G2 directly (must skip deleted pic_3 in reused G1 character parts)
    const casFromG2 = new Map<string, Uint8Array>();
    const g1DeletedSha = g1.index.artworks.find(
      (a) => a.id === "art:character:potential:chr_0000_fixture:pic_3",
    )!.variants.large.sha256;

    const g2PartsBySha = new Map(g2.manifest.parts.map((p) => [p.sha256, p]));
    for (const art of g2.index.artworks) {
      for (const variantName of ARTWORK_VARIANTS) {
        const v = art.variants[variantName];
        if (casFromG2.has(v.sha256)) continue;
        const part = g2PartsBySha.get(v.partSha256)!;
        const zipRaw = resolvePartBytes(part, tagDirs);
        expect(sha256Hex(zipRaw)).toBe(part.sha256);
        verifyStoreZip(zipRaw, { verifyPayloads: true });
        const payload = sliceVerifiedMember(zipRaw, v.member, v.offset, v.bytes);
        casFromG2.set(v.sha256, payload);
      }
    }
    expect(casFromG2.has(g1DeletedSha)).toBe(false);

    // 2. Compaction to G3: identical generation, every object already in CAS -> 0 part fetches needed
    expect(g3.manifest.publishKind).toBe("compaction");
    expect(g3.manifest.generation).toBe(g2.manifest.generation);
    expect(
      deriveGeneration({
        rules: g3.index.rules,
        region: g3.index.region,
        artworks: g3.index.artworks,
      }),
    ).toBe(g2.manifest.generation);

    let missingForG3 = 0;
    for (const art of g3.index.artworks) {
      for (const variantName of ARTWORK_VARIANTS) {
        if (!casFromG2.has(art.variants[variantName].sha256)) missingForG3++;
      }
    }
    expect(missingForG3).toBe(0);
  });
});

describe("artwork consumer contract: tamper & invariant rejection", () => {
  test("rejects buildFingerprint, readingPairing, generation, sorting, offset, and cross-group violations", () => {
    const g1 = loadGen("g1");

    const badBuildFp = structuredClone(g1.manifest);
    badBuildFp.buildFingerprint = "0".repeat(64);
    expect(() => parseArtworkManifest(badBuildFp)).toThrow(ArtworkContractError);

    const badPairing = structuredClone(g1.manifest);
    badPairing.readingPairing.indexDigests.Table = "f".repeat(64);
    expect(() => parseArtworkManifest(badPairing)).toThrow(ArtworkContractError);

    const badGen = structuredClone(g1.index);
    badGen.generation = "0".repeat(64);
    expect(() => parseArtworkIndex(badGen)).toThrow(ArtworkContractError);

    const unsorted = structuredClone(g1.index);
    [unsorted.artworks[0], unsorted.artworks[1]] = [unsorted.artworks[1], unsorted.artworks[0]];
    expect(() => parseArtworkIndex(unsorted)).toThrow(ArtworkContractError);

    const lowOffset = structuredClone(g1.index);
    lowOffset.artworks[0].variants.preview.offset = 109; // WebP min is 110
    expect(() => parseArtworkIndex(lowOffset)).toThrow(ArtworkContractError);

    const crossGroup = structuredClone(g1.index);
    const charPart = g1.manifest.parts.find((p) => p.group === "character" && p.variant === "preview")!;
    const snsArt = crossGroup.artworks.find((a) => a.group === "sns")!;
    snsArt.variants.preview.partSha256 = charPart.sha256;
    expect(() => validateArtworkPackage(g1.manifest, crossGroup, g1.coverage)).toThrow(
      ArtworkContractError,
    );

    const badLive = structuredClone(g1.manifest);
    badLive.parts[0].members = badLive.parts[0].members + 1;
    badLive.parts[0].liveMembers = badLive.parts[0].members;
    expect(() => validateArtworkPackage(badLive, g1.index, g1.coverage)).toThrow(
      ArtworkContractError,
    );
  });
});
