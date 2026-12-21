/**
 * Zero-network tests for artwork config isolation, release discovery,
 * incremental sync, CAS deduplication, tx-intent GC protection (B3), immutable
 * generation leases (B4), downgrade/pin/subscription races (B7), ZIP CRC-32
 * enforcement (S1), disk pre-check (S12), and strict CLI guards (S3/S7).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { runArtworkCommand } from "../../src/artwork/cli.js";
import { ARTWORK_FILES, sha256Hex, type ArtworkIndex, type ArtworkManifest } from "../../src/artwork/contract.js";
import { acquireArtworkLease } from "../../src/artwork/leases.js";
import { pruneArtworkStore } from "../../src/artwork/prune.js";
import { DEFAULT_ARTWORK_REPO, discoverArtworkReleases, partDownloadUrl, selectTargetArtworkRelease } from "../../src/artwork/release.js";
import { objectPathFor, readArtworkState, rollbackArtworkStore, verifyArtworkStore } from "../../src/artwork/store.js";
import { importArtwork, syncArtwork } from "../../src/artwork/sync.js";
import { DEFAULT_ARTWORK_MAX_ORIGINAL_BYTES, loadArtworkConfig, loadArtworkConfigForServer } from "../../src/config.js";
import { rmTemp, tempDir } from "../reading/helpers.js";

const FIXTURES_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");
const [G1_DIR, G2_DIR, G3_DIR] = ["g1", "g2", "g3"].map((g) => join(FIXTURES_ROOT, g)) as [string, string, string];
const G1_TAG = "artwork-initial_1000-1_main_1000-1-r1";
const G2_TAG = "artwork-initial_1000-2_main_1000-2-r1";
const G3_TAG = "artwork-initial_1000-2_main_1000-2-r2";

const temps: string[] = [];
const freshDir = (prefix = "ef-artwork-sync-"): string => { const d = tempDir(prefix); temps.push(d); return d; };
afterEach(() => { while (temps.length > 0) rmTemp(temps.pop()!); });

const loadFixtureIndex = (dir: string): ArtworkIndex =>
  JSON.parse(gunzipSync(readFileSync(join(dir, ARTWORK_FILES.indexGzip))).toString("utf8")) as ArtworkIndex;
const loadFixtureManifest = (dir: string): ArtworkManifest =>
  JSON.parse(readFileSync(join(dir, ARTWORK_FILES.manifest), "utf8")) as ArtworkManifest;

interface StubHostOptions {
  releases: Array<{ tag: string; dir: string; draft?: boolean; prerelease?: boolean }>;
  failAsset?: (tag: string, name: string) => Response | null | Promise<Response | null>;
  failApi?: () => Response | null;
}

function createReleaseStub(options: StubHostOptions) {
  const byTag = new Map(options.releases.map((r) => [r.tag, r.dir]));
  const state = { apiCalls: 0, assetDownloads: [] as string[] };

  const fetcher = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname === "api.github.com") {
      state.apiCalls++;
      const override = options.failApi?.();
      if (override) return override;
      const body = options.releases.map((r) => ({
        tag_name: r.tag,
        draft: Boolean(r.draft),
        prerelease: Boolean(r.prerelease),
        assets: readdirSync(r.dir).sort().map((name) => ({
          name,
          size: readFileSync(join(r.dir, name)).length,
          browser_download_url: `https://github.com/${DEFAULT_ARTWORK_REPO}/releases/download/${r.tag}/${name}`,
        })),
      }));
      return new Response(JSON.stringify(body), { status: 200 });
    }
    const segments = url.pathname.split("/");
    const name = decodeURIComponent(segments.at(-1) ?? "");
    const tag = decodeURIComponent(segments.at(-2) ?? "");
    state.assetDownloads.push(`${tag}/${name}`);
    const fail = await options.failAsset?.(tag, name);
    if (fail) return fail;
    const dir = byTag.get(tag);
    if (!dir) return new Response("not found", { status: 404 });
    const filePath = join(dir, name);
    if (!existsSync(filePath)) return new Response("not found", { status: 404 });
    return new Response(readFileSync(filePath), { status: 200 });
  }) as typeof fetch;

  return { get apiCalls() { return state.apiCalls; }, get assetDownloads() { return state.assetDownloads; }, fetcher };
}

describe("artwork config parsing & server isolation (MCP-S5/S6)", () => {
  it("parses EF_ARTWORK_MAX_ORIGINAL_BYTES and isolates invalid EF_ARTWORK_* in server loader", () => {
    expect(loadArtworkConfig({})).toMatchObject({ maxOriginalBytes: DEFAULT_ARTWORK_MAX_ORIGINAL_BYTES, cacheMaxBytes: 512 * 1024 * 1024, configError: null });
    expect(loadArtworkConfig({ EF_ARTWORK_MAX_ORIGINAL_BYTES: "2000000", EF_ARTWORK_ORIGINAL: "true" })).toMatchObject({ maxOriginalBytes: 2_000_000, includeOriginal: true });
    expect(() => loadArtworkConfig({ EF_ARTWORK_MAX_ORIGINAL_BYTES: "0" })).toThrow();
    expect(() => loadArtworkConfig({ EF_ARTWORK_MAX_INLINE_BYTES: "not-a-num" })).toThrow();
    expect(() => loadArtworkConfig({ EF_ARTWORK_ORIGINAL: "maybe" })).toThrow();

    const isolatedOff = loadArtworkConfigForServer({ EF_ARTWORK_MODE: "off", EF_ARTWORK_MAX_INLINE_BYTES: "bad" });
    expect(isolatedOff.mode).toBe("off");
    expect(isolatedOff.configError).toMatch(/EF_ARTWORK_MAX_INLINE_BYTES/);

    const isolatedSync = loadArtworkConfigForServer({ EF_ARTWORK_MODE: "sync", EF_ARTWORK_MAX_INLINE_BYTES: "bad" });
    expect(isolatedSync.mode).toBe("sync");
    expect(isolatedSync.configError).toMatch(/EF_ARTWORK_MAX_INLINE_BYTES/);
  });
});

describe("artwork release discovery & URL resolution", () => {
  it("filters drafts/prereleases, sorts ascending, and builds deterministic part URLs", async () => {
    const stub = createReleaseStub({
      releases: [
        { tag: G3_TAG, dir: G3_DIR },
        { tag: G1_TAG, dir: G1_DIR },
        { tag: G2_TAG, dir: G2_DIR },
        { tag: "artwork-initial_9999-1_main_9999-1-r1", dir: G1_DIR, draft: true },
        { tag: "artwork-initial_9999-2_main_9999-2-r1", dir: G1_DIR, prerelease: true },
      ],
    });
    const map = await discoverArtworkReleases(DEFAULT_ARTWORK_REPO, { fetcher: stub.fetcher });
    expect(stub.apiCalls).toBe(1);
    expect(map.candidates.map((c) => c.tag)).toEqual([G1_TAG, G2_TAG, G3_TAG]);
    expect(selectTargetArtworkRelease(map, null)?.tag).toBe(G3_TAG);
    expect(selectTargetArtworkRelease(map, G1_TAG)?.tag).toBe(G1_TAG);
    expect(() => selectTargetArtworkRelease(map, "artwork-initial_9999-1_main_9999-1-r1")).toThrow(/未在正式发布中找到/);

    const reusedPart = loadFixtureManifest(G2_DIR).parts.find((p) => p.releaseTag === G1_TAG)!;
    expect(partDownloadUrl(DEFAULT_ARTWORK_REPO, reusedPart, undefined, "https://github.com")).toBe(
      `https://github.com/${DEFAULT_ARTWORK_REPO}/releases/download/${reusedPart.releaseTag}/${reusedPart.asset}`,
    );
  });
});

describe("artwork sync & CAS deduplication", () => {
  it("performs G1 initial preview+large sync (6 parts) and same-gen --original augmentation (3 parts)", async () => {
    const home = join(freshDir(), "artwork");
    const stub = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }] });

    const first = await syncArtwork(home, { releaseClient: { fetcher: stub.fetcher } });
    expect(first).toMatchObject({ tag: G1_TAG, downloadedParts: 6, objectsWritten: 16, objectsReusedFromCas: 0 });
    expect(first.syncedScopes.some((s) => s.variant === "original")).toBe(false);
    expect(stub.assetDownloads.some((d) => d.includes("-original-"))).toBe(false);

    const orig0 = loadFixtureIndex(G1_DIR).artworks[0]!.variants.original;
    expect(existsSync(objectPathFor(home, orig0.sha256, orig0.mime))).toBe(false);
    expect((await verifyArtworkStore(home, { deep: true })).checkedObjects).toBe(16);

    const augmented = await syncArtwork(home, { includeOriginal: true, releaseClient: { fetcher: stub.fetcher } });
    expect(augmented).toMatchObject({ tag: G1_TAG, downloadedParts: 3, objectsWritten: 8, objectsReusedFromCas: 16 });
    expect(augmented.dirName).not.toBe(first.dirName);
    expect(augmented.syncedScopes.length).toBe(9);
    expect(existsSync(objectPathFor(home, orig0.sha256, orig0.mime))).toBe(true);

    const state = await readArtworkState(home);
    expect(state?.previous).toBeNull();
    expect(state?.subscriptions.includeOriginal).toBe(true);
    expect((await verifyArtworkStore(home, { deep: true })).checkedObjects).toBe(24);
  });

  it("upgrades G1 -> G2 incrementally, skips deleted pic_3 on fresh G2 install, and hits 100% CAS on G2 -> G3 compaction", async () => {
    const home = join(freshDir(), "artwork");
    const g1Stub = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }] });
    await syncArtwork(home, { releaseClient: { fetcher: g1Stub.fetcher } });

    const g12Stub = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }, { tag: G2_TAG, dir: G2_DIR }] });
    const g2Res = await syncArtwork(home, { releaseClient: { fetcher: g12Stub.fetcher } });
    expect(g2Res).toMatchObject({ tag: G2_TAG, downloadedParts: 4 });
    expect(g2Res.objectsReusedFromCas).toBeGreaterThan(0);

    const g123Stub = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }, { tag: G2_TAG, dir: G2_DIR }, { tag: G3_TAG, dir: G3_DIR }] });
    const g3Res = await syncArtwork(home, { releaseClient: { fetcher: g123Stub.fetcher } });
    expect(g3Res).toMatchObject({ tag: G3_TAG, downloadedParts: 0, downloadedBytes: 0, objectsWritten: 0, objectsReusedFromCas: 16 });
    expect((await verifyArtworkStore(home, { deep: true })).tag).toBe(G3_TAG);

    const freshHome = join(freshDir(), "artwork-fresh-g2");
    await syncArtwork(freshHome, { releaseClient: { fetcher: g12Stub.fetcher } });
    const deletedPic3 = loadFixtureIndex(G1_DIR).artworks.find((a) => a.id.endsWith(":pic_3"))!;
    expect(existsSync(objectPathFor(freshHome, deletedPic3.variants.large.sha256, "image/webp"))).toBe(false);
    expect(existsSync(objectPathFor(freshHome, deletedPic3.variants.preview.sha256, "image/webp"))).toBe(false);
  });
});

describe("offline importArtwork & ZIP CRC-32 verification (MCP-S1)", () => {
  it("imports G1/G2 offline via CAS and rejects corrupt CRC-32 inside ZIP", async () => {
    const home = join(freshDir(), "artwork");
    const g1Import = await importArtwork(home, G1_DIR);
    expect(g1Import.tag).toBe(G1_TAG);
    expect(g1Import.objectsWritten).toBe(16);
    expect((await verifyArtworkStore(home, { deep: true })).checkedObjects).toBe(16);

    const g2Import = await importArtwork(home, G2_DIR);
    expect(g2Import.tag).toBe(G2_TAG);
    expect(g2Import.objectsReusedFromCas).toBe(12);
    expect(g2Import.objectsWritten).toBe(4);
    expect((await verifyArtworkStore(home, { deep: true })).tag).toBe(G2_TAG);

    const emptyHome = join(freshDir(), "artwork-empty");
    await expect(importArtwork(emptyHome, G2_DIR)).rejects.toThrow(/缺少依赖分片/);

    const bundledG2 = join(freshDir(), "g2-full");
    mkdirSync(bundledG2, { recursive: true });
    for (const f of readdirSync(G1_DIR)) if (f.endsWith(".zip")) copyFileSync(join(G1_DIR, f), join(bundledG2, f));
    for (const f of readdirSync(G2_DIR)) copyFileSync(join(G2_DIR, f), join(bundledG2, f));
    expect((await importArtwork(emptyHome, bundledG2)).tag).toBe(G2_TAG);

    // Tamper CRC-32 in both LFH and CD of one part ZIP while updating part/index/manifest hashes -> S1 rejects!
    const badCrcDir = join(freshDir(), "g1-bad-crc");
    mkdirSync(badCrcDir, { recursive: true });
    for (const f of readdirSync(G1_DIR)) copyFileSync(join(G1_DIR, f), join(badCrcDir, f));
    const manifest = loadFixtureManifest(badCrcDir);
    const index = loadFixtureIndex(badCrcDir);
    const targetPart = manifest.parts.find((p) => p.group === "character" && p.variant === "preview")!;
    const oldSha = targetPart.sha256;
    const zipBuf = new Uint8Array(readFileSync(join(badCrcDir, targetPart.asset)));
    const view = new DataView(zipBuf.buffer, zipBuf.byteOffset, zipBuf.byteLength);
    const cdOffset = view.getUint32(zipBuf.length - 22 + 16, true);
    const badCrc = (view.getUint32(14, true) ^ 0xffffffff) >>> 0;
    view.setUint32(14, badCrc, true);
    view.setUint32(cdOffset + 16, badCrc, true);
    const newSha = sha256Hex(zipBuf);
    const newAsset = `artwork-part-${targetPart.group}-${targetPart.variant}-${newSha.slice(0, 16)}.zip`;
    writeFileSync(join(badCrcDir, newAsset), zipBuf);
    targetPart.sha256 = newSha;
    targetPart.asset = newAsset;
    for (const art of index.artworks) {
      if (art.group === "character" && art.variants.preview.partSha256 === oldSha) {
        art.variants.preview.partSha256 = newSha;
      }
    }
    const indexBuf = Buffer.from(JSON.stringify(index));
    const indexGz = gzipSync(indexBuf);
    manifest.index = { bytes: indexBuf.length, sha256: sha256Hex(indexBuf), gzipBytes: indexGz.length, gzipSha256: sha256Hex(indexGz) };
    writeFileSync(join(badCrcDir, ARTWORK_FILES.indexGzip), indexGz);
    writeFileSync(join(badCrcDir, ARTWORK_FILES.manifest), JSON.stringify(manifest));

    await expect(importArtwork(join(freshDir(), "artwork-crc"), badCrcDir)).rejects.toThrow(/CRC-32/);
  });
});

describe("concurrency, tx-intent GC (B3), immutable leases (B4), and races (B7/S12)", () => {
  it("protects staged & reused objects during mid-sync prune (B3), deep-verifies before promote, and checks disk space (S12)", async () => {
    const home = join(freshDir(), "artwork");
    const g1Stub = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }] });
    let sawEarlyTxIntent = false;
    await expect(
      syncArtwork(home, {
        freeBytes: async () => {
          const txDirs = readdirSync(join(home, "tmp")).filter((d) => d.startsWith("tx-"));
          sawEarlyTxIntent = txDirs.length === 1 && existsSync(join(home, "tmp", txDirs[0]!, "tx-intent.json"));
          return 1024;
        },
        releaseClient: { fetcher: g1Stub.fetcher },
      }),
    ).rejects.toThrow(/磁盘空间不足/);
    expect(sawEarlyTxIntent).toBe(true);
    expect(g1Stub.assetDownloads.some((d) => d.includes("artwork-part-"))).toBe(false);

    // Install G1, shrink to character so sns objects become unreferenced, then re-sync sns while pruning mid-flight.
    await syncArtwork(home, { releaseClient: { fetcher: g1Stub.fetcher } });
    await syncArtwork(home, { groups: ["character"], replaceGroups: true, releaseClient: { fetcher: g1Stub.fetcher } });

    let partHits = 0;
    let pruneRan = false;
    const raceStub = createReleaseStub({
      releases: [{ tag: G1_TAG, dir: G1_DIR }, { tag: G2_TAG, dir: G2_DIR }],
      failAsset: async (_tag, name) => {
        if (!name.startsWith("artwork-part-")) return null;
        partHits++;
        if (partHits === 2) {
          const txDirs = readdirSync(join(home, "tmp")).filter((d) => d.startsWith("tx-"));
          expect(txDirs.length).toBe(1);
          expect(existsSync(join(home, "tmp", txDirs[0]!, "tx-intent.json"))).toBe(true);
          expect(existsSync(join(home, "tmp", txDirs[0]!, "staged-objects"))).toBe(true);
          expect((await pruneArtworkStore(home)).aborted).toBe(false);
          pruneRan = true;
        }
        return null;
      },
    });
    const res = await syncArtwork(home, { groups: ["sns"], releaseClient: { fetcher: raceStub.fetcher } });
    expect(pruneRan).toBe(true);
    expect(res.tag).toBe(G2_TAG);
    expect(res.syncedScopes.length).toBe(4);
    expect((await verifyArtworkStore(home, { deep: true })).checkedObjects).toBe(8);

    // B3 deep pre-promotion verify: same-length bit-flip of a reusable CAS object mid-sync MUST abort promotion.
    const charArt = loadFixtureIndex(G2_DIR).artworks.find((a) => a.group === "character")!;
    const charPath = objectPathFor(home, charArt.variants.large.sha256, charArt.variants.large.mime);
    const origBytes = new Uint8Array(readFileSync(charPath));
    let corruptedMidSync = false;
    const corruptStub = createReleaseStub({
      releases: [{ tag: G1_TAG, dir: G1_DIR }, { tag: G2_TAG, dir: G2_DIR }],
      failAsset: (_tag, name) => {
        if (!corruptedMidSync && name.startsWith("artwork-part-")) {
          corruptedMidSync = true;
          const bad = new Uint8Array(origBytes);
          bad[bad.length - 1]! ^= 0xff;
          writeFileSync(charPath, bad);
        }
        return null;
      },
    });
    const curBefore = (await readArtworkState(home))?.current;
    await expect(syncArtwork(home, { groups: ["reading"], releaseClient: { fetcher: corruptStub.fetcher } })).rejects.toThrow(/SHA-256|魔数/);
    expect(corruptedMidSync).toBe(true);
    expect((await readArtworkState(home))?.current).toBe(curBefore);
    writeFileSync(charPath, origBytes);
  });

  it("installs --replace-groups into a new immutable dir so leased old dir survives prune (B4)", async () => {
    const home = join(freshDir(), "artwork");
    const stub = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }] });
    const full = await syncArtwork(home, { releaseClient: { fetcher: stub.fetcher } });
    const lease = await acquireArtworkLease(home, full.dirName);
    const snsObj = loadFixtureIndex(G1_DIR).artworks.find((a) => a.group === "sns")!.variants.large;
    const snsPath = objectPathFor(home, snsObj.sha256, snsObj.mime);

    const shrunk = await syncArtwork(home, {
      groups: ["character"],
      replaceGroups: true,
      releaseClient: { fetcher: stub.fetcher },
    });
    expect(shrunk.dirName).not.toBe(full.dirName);
    expect((await readArtworkState(home))?.previous).toBeNull();

    const whileLeased = await pruneArtworkStore(home);
    expect(whileLeased.aborted).toBe(false);
    expect(existsSync(join(home, "generations", full.dirName))).toBe(true);
    expect(existsSync(snsPath)).toBe(true);

    await lease.release();
    const afterRelease = await pruneArtworkStore(home);
    expect(afterRelease.removedGenerations).toContain(full.dirName);
    expect(afterRelease.removedObjects).toBeGreaterThan(0);
    expect(existsSync(snsPath)).toBe(false);
    expect((await verifyArtworkStore(home, { deep: true })).dirName).toBe(shrunk.dirName);
  });

  it("refuses unpinned downgrade, envPin+--pin conflicts, and preserves concurrent additive groups (B7)", async () => {
    const home = join(freshDir(), "artwork");
    const g123 = createReleaseStub({
      releases: [{ tag: G1_TAG, dir: G1_DIR }, { tag: G2_TAG, dir: G2_DIR }, { tag: G3_TAG, dir: G3_DIR }],
    });
    const g1Only = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }] });

    await syncArtwork(home, { groups: ["character"], releaseClient: { fetcher: g123.fetcher } });
    await expect(syncArtwork(home, { releaseClient: { fetcher: g1Only.fetcher } })).rejects.toThrow(/拒绝降级同步/);
    await expect(
      syncArtwork(home, { envPin: G1_TAG, pin: G2_TAG, releaseClient: { fetcher: g123.fetcher } }),
    ).rejects.toThrow(/EF_ARTWORK_PIN/);
    await expect(
      syncArtwork(home, { envPin: G1_TAG, unpin: true, releaseClient: { fetcher: g123.fetcher } }),
    ).rejects.toThrow(/EF_ARTWORK_PIN/);

    // Concurrent additive sync: Writer B commits "reading" while Writer A downloads "sns" -> both preserved.
    let injectedB = false;
    const racingA = createReleaseStub({
      releases: [{ tag: G1_TAG, dir: G1_DIR }, { tag: G2_TAG, dir: G2_DIR }, { tag: G3_TAG, dir: G3_DIR }],
      failAsset: async (_tag, name) => {
        if (!injectedB && name.startsWith("artwork-part-")) {
          injectedB = true;
          await syncArtwork(home, { groups: ["reading"], releaseClient: { fetcher: g123.fetcher } });
        }
        return null;
      },
    });
    await syncArtwork(home, { groups: ["sns"], releaseClient: { fetcher: racingA.fetcher } });
    expect(injectedB).toBe(true);
    expect(new Set((await readArtworkState(home))?.subscriptions.groups)).toEqual(new Set(["character", "reading", "sns"]));
    expect((await verifyArtworkStore(home, { deep: true })).checkedObjects).toBe(16);

    // B7 concurrent subscription expansion abort: Writer B enables --original while Writer A only syncs preview+large for sns.
    const raceHome = join(freshDir(), "artwork-b7-abort");
    await syncArtwork(raceHome, { groups: ["character"], releaseClient: { fetcher: g123.fetcher } });
    let injectedOrig = false;
    const racingOrig = createReleaseStub({
      releases: [{ tag: G1_TAG, dir: G1_DIR }, { tag: G2_TAG, dir: G2_DIR }, { tag: G3_TAG, dir: G3_DIR }],
      failAsset: async (_tag, name) => {
        if (!injectedOrig && name.startsWith("artwork-part-")) {
          injectedOrig = true;
          await syncArtwork(raceHome, { includeOriginal: true, releaseClient: { fetcher: g123.fetcher } });
        }
        return null;
      },
    });
    await expect(syncArtwork(raceHome, { groups: ["sns"], releaseClient: { fetcher: racingOrig.fetcher } })).rejects.toThrow(/并发写入导致订阅范围发生变化/);
    expect(injectedOrig).toBe(true);
    const afterAbort = await readArtworkState(raceHome);
    expect(afterAbort?.subscriptions).toEqual({ groups: ["character"], includeOriginal: true });
    expect((await verifyArtworkStore(raceHome, { deep: true })).checkedObjects).toBe(9);
  });
});

describe("failure isolation, pin/envPin precedence, rollback, and strict CLI (MCP-S3/S7/S12)", () => {
  it("preserves active current on part 404 or API 429 rate-limit", async () => {
    const home = join(freshDir(), "artwork");
    const g1Stub = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }] });
    const base = await syncArtwork(home, { releaseClient: { fetcher: g1Stub.fetcher } });

    const stub404 = createReleaseStub({
      releases: [{ tag: G1_TAG, dir: G1_DIR }, { tag: G2_TAG, dir: G2_DIR }],
      failAsset: (_tag, name) => (name.startsWith("artwork-part-") ? new Response("missing", { status: 404 }) : null),
    });
    await expect(syncArtwork(home, { releaseClient: { fetcher: stub404.fetcher, maxRetries: 0 } })).rejects.toThrow(/HTTP 404/);
    expect((await readArtworkState(home))?.current).toBe(base.dirName);
    expect(readdirSync(join(home, "tmp"))).toEqual([]);

    const stub429 = createReleaseStub({
      releases: [{ tag: G2_TAG, dir: G2_DIR }],
      failApi: () => new Response("rate limited", { status: 429, headers: { "x-ratelimit-remaining": "0" } }),
    });
    await expect(syncArtwork(home, { releaseClient: { fetcher: stub429.fetcher, maxRetries: 0 } })).rejects.toThrow(/请求次数已达上限/);
    expect((await readArtworkState(home))?.current).toBe(base.dirName);
  });

  it("handles persisted --pin, envPin override without overwriting pin, unpin, and rollback", async () => {
    const home = join(freshDir(), "artwork");
    const stub = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }, { tag: G2_TAG, dir: G2_DIR }] });

    const pinned = await syncArtwork(home, { pin: G1_TAG, releaseClient: { fetcher: stub.fetcher } });
    expect((await readArtworkState(home))?.pin).toBe(G1_TAG);

    const envOverridden = await syncArtwork(home, { envPin: G2_TAG, releaseClient: { fetcher: stub.fetcher } });
    const afterEnv = await readArtworkState(home);
    expect(afterEnv?.current).toBe(envOverridden.dirName);
    expect(afterEnv?.previous).toBe(pinned.dirName);
    expect(afterEnv?.pin).toBe(G1_TAG);

    const rolled = await rollbackArtworkStore(home);
    expect(rolled.current).toBe(pinned.dirName);
    expect(rolled.previous).toBe(envOverridden.dirName);

    const unpinned = await syncArtwork(home, { unpin: true, releaseClient: { fetcher: stub.fetcher } });
    expect(unpinned.tag).toBe(G2_TAG);
    expect((await readArtworkState(home))?.pin).toBeNull();
  });

  it("enforces strict per-subcommand CLI flags, safe export targets (incl. EF_STORY_DB), synced scopes, and rich JSON status", async () => {
    const root = freshDir();
    const home = join(root, "artwork");
    const storyHome = join(root, "reading");
    const storyDb = join(root, "explicit.sqlite");
    writeFileSync(storyDb, "sentinel-db");
    const env = { EF_ARTWORK_HOME: home, EF_STORY_HOME: storyHome, EF_STORY_DB: storyDb, EF_ARTWORK_MODE: "sync" };
    const stub = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }, { tag: G2_TAG, dir: G2_DIR }] });
    const run = async (argv: string[], extraEnv: Record<string, string | undefined> = {}) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runArtworkCommand(
        argv,
        { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) },
        { env: { ...env, ...extraEnv }, fetcher: stub.fetcher },
      );
      return { code, out: out.join("\n"), err: err.join("\n") };
    };

    expect((await run(["help"])).code).toBe(0);
    // S7: unsupported flag on sync must exit 2 and never create or mutate the store.
    const badSync = await run(["sync", "--dry-run"]);
    expect(badSync.code).toBe(2);
    expect(badSync.err).toMatch(/不支持选项：--dry-run/);
    expect(existsSync(home)).toBe(false);
    expect((await run(["sync", "--timeout", "0"])).code).toBe(2);
    expect((await run(["status", "extra"])).code).toBe(2);

    const json0 = JSON.parse((await run(["status"])).out) as { state: string; pairingStatus: string; disk: { totalObjectsBytes: number } };
    expect(json0).toMatchObject({ state: "uninstalled", pairingStatus: "uninstalled" });
    expect(json0.disk.totalObjectsBytes).toBe(0);

    expect((await run(["sync", "--pin", G1_TAG, "--timeout", "5"])).code).toBe(0);
    expect((await run(["sync", "--unpin"])).code).toBe(0);
    expect((await run(["verify", "--deep"])).code).toBe(0);

    // S7: exporting inside artworkHome, storyHome, or over EF_STORY_DB + SQLite sidecars is rejected.
    const stateBefore = readFileSync(join(home, "state.json"), "utf8");
    const badOut = await run(["export", "art:character:portrait:chr_0000_fixture", "--variant", "large", "--out", join(home, "state.json")]);
    expect(badOut.code).toBe(1);
    expect(badOut.err).toMatch(/目录内部/);
    expect(readFileSync(join(home, "state.json"), "utf8")).toBe(stateBefore);
    for (const target of [storyDb, `${storyDb}-wal`, `${storyDb}-shm`, `${storyDb}-journal`]) {
      const r = await run(["export", "art:character:portrait:chr_0000_fixture", "--variant", "large", "--out", target]);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/不能覆盖/);
    }
    expect(readFileSync(storyDb, "utf8")).toBe("sentinel-db");

    // S3: exporting an unsynced variant ("original") is rejected cleanly.
    const unsyncedExp = await run(["export", "art:character:portrait:chr_0000_fixture", "--variant", "original", "--out", join(root, "out", "orig.png")]);
    expect(unsyncedExp.code).toBe(1);
    expect(unsyncedExp.err).toMatch(/已同步/);

    const exportPath = join(root, "out", "portrait.webp");
    expect((await run(["export", "art:character:portrait:chr_0000_fixture", "--variant", "large", "--out", exportPath])).code).toBe(0);
    expect(existsSync(exportPath)).toBe(true);

    // S12: status respects EF_ARTWORK_PIN (even when non-current) before rollback.
    const pinnedStatus = JSON.parse((await run(["status"], { EF_ARTWORK_PIN: G1_TAG })).out) as { state: string; current: { tag: string } };
    expect(pinnedStatus.state).toBe("ready");
    expect(pinnedStatus.current.tag).toBe(G1_TAG);

    expect((await run(["rollback"])).code).toBe(0);
    expect((await run(["prune", "--dry-run"])).code).toBe(0);

    const json1 = JSON.parse((await run(["status"])).out) as { state: string; pairingStatus: string; current: { tag: string }; disk: { protectedSyncBytes: number } };
    expect(json1.state).toBe("ready");
    expect(json1.current.tag).toBe(G1_TAG);
    expect(json1.pairingStatus).toBe("no_story_snapshot");
    expect(json1.disk.protectedSyncBytes).toBeGreaterThan(0);
  });
});
