/**
 * Zero-network tests for artwork release discovery, incremental sync, CAS
 * deduplication, compaction 0-byte upgrade, offline import, failure isolation,
 * pin/envPin precedence, rollback, and CLI subcommands.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { runArtworkCommand } from "../../src/artwork/cli.js";
import { ARTWORK_FILES, type ArtworkIndex, type ArtworkManifest } from "../../src/artwork/contract.js";
import {
  DEFAULT_ARTWORK_REPO,
  discoverArtworkReleases,
  partDownloadUrl,
  selectTargetArtworkRelease,
} from "../../src/artwork/release.js";
import {
  objectPathFor,
  readArtworkState,
  rollbackArtworkStore,
  verifyArtworkStore,
} from "../../src/artwork/store.js";
import { importArtwork, syncArtwork } from "../../src/artwork/sync.js";
import { rmTemp, tempDir } from "../reading/helpers.js";

const FIXTURES_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");
const G1_DIR = join(FIXTURES_ROOT, "g1");
const G2_DIR = join(FIXTURES_ROOT, "g2");
const G3_DIR = join(FIXTURES_ROOT, "g3");

const G1_TAG = "artwork-initial_1000-1_main_1000-1-r1";
const G2_TAG = "artwork-initial_1000-2_main_1000-2-r1";
const G3_TAG = "artwork-initial_1000-2_main_1000-2-r2";

const temps: string[] = [];
const freshDir = (prefix = "ef-artwork-sync-"): string => {
  const d = tempDir(prefix);
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length > 0) rmTemp(temps.pop()!);
});

function loadFixtureIndex(dir: string): ArtworkIndex {
  const gz = readFileSync(join(dir, ARTWORK_FILES.indexGzip));
  return JSON.parse(gunzipSync(gz).toString("utf8")) as ArtworkIndex;
}

function loadFixtureManifest(dir: string): ArtworkManifest {
  return JSON.parse(readFileSync(join(dir, ARTWORK_FILES.manifest), "utf8")) as ArtworkManifest;
}

interface StubHostOptions {
  releases: Array<{ tag: string; dir: string; draft?: boolean; prerelease?: boolean }>;
  failAsset?: (tag: string, name: string) => Response | null;
  failApi?: () => Response | null;
}

function createReleaseStub(options: StubHostOptions): {
  apiCalls: number;
  assetDownloads: string[];
  fetcher: typeof fetch;
} {
  const byTag = new Map(options.releases.map((r) => [r.tag, r.dir]));
  const state = { apiCalls: 0, assetDownloads: [] as string[] };

  const fetcher = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname === "api.github.com") {
      state.apiCalls++;
      const override = options.failApi?.();
      if (override) return override;
      const body = options.releases.map((r) => {
        const files = readdirSync(r.dir).sort();
        return {
          tag_name: r.tag,
          draft: Boolean(r.draft),
          prerelease: Boolean(r.prerelease),
          assets: files.map((name) => {
            const bytes = readFileSync(join(r.dir, name));
            return {
              name,
              size: bytes.length,
              browser_download_url: `https://github.com/${DEFAULT_ARTWORK_REPO}/releases/download/${r.tag}/${name}`,
            };
          }),
        };
      });
      return new Response(JSON.stringify(body), { status: 200 });
    }

    const segments = url.pathname.split("/");
    const name = decodeURIComponent(segments.at(-1) ?? "");
    const tag = decodeURIComponent(segments.at(-2) ?? "");
    state.assetDownloads.push(`${tag}/${name}`);
    const fail = options.failAsset?.(tag, name);
    if (fail) return fail;

    const dir = byTag.get(tag);
    if (!dir) return new Response("not found", { status: 404 });
    const filePath = join(dir, name);
    if (!existsSync(filePath)) return new Response("not found", { status: 404 });
    return new Response(readFileSync(filePath), { status: 200 });
  }) as typeof fetch;

  return {
    get apiCalls() {
      return state.apiCalls;
    },
    get assetDownloads() {
      return state.assetDownloads;
    },
    fetcher,
  };
}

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
    expect(() => selectTargetArtworkRelease(map, "artwork-initial_9999-1_main_9999-1-r1")).toThrow(
      /未在正式发布中找到/,
    );

    const g2Manifest = loadFixtureManifest(G2_DIR);
    const reusedPart = g2Manifest.parts.find((p) => p.releaseTag === G1_TAG)!;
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
    expect(first.tag).toBe(G1_TAG);
    expect(first.downloadedParts).toBe(6);
    expect(first.objectsWritten).toBe(16);
    expect(first.objectsReusedFromCas).toBe(0);
    expect(first.syncedScopes.some((s) => s.variant === "original")).toBe(false);
    expect(stub.assetDownloads.some((d) => d.includes("-original-"))).toBe(false);

    const g1Index = loadFixtureIndex(G1_DIR);
    const orig0 = g1Index.artworks[0]!.variants.original;
    expect(existsSync(objectPathFor(home, orig0.sha256, orig0.mime))).toBe(false);

    const verified1 = await verifyArtworkStore(home, { deep: true });
    expect(verified1.checkedObjects).toBe(16);

    const augmented = await syncArtwork(home, {
      includeOriginal: true,
      releaseClient: { fetcher: stub.fetcher },
    });
    expect(augmented.tag).toBe(G1_TAG);
    expect(augmented.downloadedParts).toBe(3);
    expect(augmented.objectsWritten).toBe(8);
    expect(augmented.objectsReusedFromCas).toBe(16);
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

    const g12Stub = createReleaseStub({
      releases: [
        { tag: G1_TAG, dir: G1_DIR },
        { tag: G2_TAG, dir: G2_DIR },
      ],
    });
    const g2Res = await syncArtwork(home, { releaseClient: { fetcher: g12Stub.fetcher } });
    expect(g2Res.tag).toBe(G2_TAG);
    // Only 4 new G2 parts (character preview/large + sns preview/large); G1 reused character & reading hit CAS!
    expect(g2Res.downloadedParts).toBe(4);
    expect(g2Res.objectsReusedFromCas).toBeGreaterThan(0);

    // G2 -> G3 compaction: 0 parts downloaded, 0 bytes downloaded (100% CAS hit!).
    const g123Stub = createReleaseStub({
      releases: [
        { tag: G1_TAG, dir: G1_DIR },
        { tag: G2_TAG, dir: G2_DIR },
        { tag: G3_TAG, dir: G3_DIR },
      ],
    });
    const g3Res = await syncArtwork(home, { releaseClient: { fetcher: g123Stub.fetcher } });
    expect(g3Res.tag).toBe(G3_TAG);
    expect(g3Res.downloadedParts).toBe(0);
    expect(g3Res.downloadedBytes).toBe(0);
    expect(g3Res.objectsWritten).toBe(0);
    expect(g3Res.objectsReusedFromCas).toBe(16);
    expect((await verifyArtworkStore(home, { deep: true })).tag).toBe(G3_TAG);

    // Fresh G2 install must NOT extract deleted pic_3 from partially-reused G1 character part.
    const freshHome = join(freshDir(), "artwork-fresh-g2");
    const freshG2 = await syncArtwork(freshHome, { releaseClient: { fetcher: g12Stub.fetcher } });
    expect(freshG2.tag).toBe(G2_TAG);
    const g1Index = loadFixtureIndex(G1_DIR);
    const deletedPic3 = g1Index.artworks.find((a) => a.id.endsWith(":pic_3"))!;
    expect(existsSync(objectPathFor(freshHome, deletedPic3.variants.large.sha256, "image/webp"))).toBe(false);
    expect(existsSync(objectPathFor(freshHome, deletedPic3.variants.preview.sha256, "image/webp"))).toBe(false);
  });
});

describe("offline importArtwork", () => {
  it("imports G1 into empty CAS and imports G2 without historical G1 parts when CAS is populated", async () => {
    const home = join(freshDir(), "artwork");
    const g1Import = await importArtwork(home, G1_DIR);
    expect(g1Import.tag).toBe(G1_TAG);
    expect(g1Import.downloadedParts).toBe(0);
    expect(g1Import.downloadedBytes).toBe(0);
    expect(g1Import.objectsWritten).toBe(16);
    expect((await verifyArtworkStore(home, { deep: true })).checkedObjects).toBe(16);

    // G2_DIR intentionally omits G1's reused parts; local CAS supplies them!
    const g2Import = await importArtwork(home, G2_DIR);
    expect(g2Import.tag).toBe(G2_TAG);
    expect(g2Import.downloadedParts).toBe(0);
    expect(g2Import.objectsReusedFromCas).toBe(12);
    expect(g2Import.objectsWritten).toBe(4);
    expect((await verifyArtworkStore(home, { deep: true })).tag).toBe(G2_TAG);

    // Empty CAS importing G2 directly without historical parts must fail cleanly.
    const emptyHome = join(freshDir(), "artwork-empty");
    await expect(importArtwork(emptyHome, G2_DIR)).rejects.toThrow(/缺少依赖分片/);

    // Copy missing G1 parts alongside G2 files into a self-contained offline dir -> succeeds.
    const bundledG2 = join(freshDir(), "g2-full");
    mkdirSync(bundledG2, { recursive: true });
    for (const f of readdirSync(G1_DIR)) {
      if (f.endsWith(".zip")) copyFileSync(join(G1_DIR, f), join(bundledG2, f));
    }
    for (const f of readdirSync(G2_DIR)) {
      copyFileSync(join(G2_DIR, f), join(bundledG2, f));
    }
    const fullImport = await importArtwork(emptyHome, bundledG2);
    expect(fullImport.tag).toBe(G2_TAG);
    expect((await verifyArtworkStore(emptyHome, { deep: true })).checkedObjects).toBe(16);
  });
});

describe("failure isolation, pin/envPin precedence, rollback, and CLI", () => {
  it("preserves active current on part 404 or API 429 rate-limit", async () => {
    const home = join(freshDir(), "artwork");
    const g1Stub = createReleaseStub({ releases: [{ tag: G1_TAG, dir: G1_DIR }] });
    const base = await syncArtwork(home, { releaseClient: { fetcher: g1Stub.fetcher } });

    const stub404 = createReleaseStub({
      releases: [
        { tag: G1_TAG, dir: G1_DIR },
        { tag: G2_TAG, dir: G2_DIR },
      ],
      failAsset: (_tag, name) =>
        name.startsWith("artwork-part-") ? new Response("missing", { status: 404 }) : null,
    });
    await expect(syncArtwork(home, { releaseClient: { fetcher: stub404.fetcher } })).rejects.toThrow(
      /HTTP 404/,
    );
    expect((await readArtworkState(home))?.current).toBe(base.dirName);
    expect(readdirSync(join(home, "tmp"))).toEqual([]);

    const stub429 = createReleaseStub({
      releases: [{ tag: G2_TAG, dir: G2_DIR }],
      failApi: () =>
        new Response("rate limited", { status: 429, headers: { "x-ratelimit-remaining": "0" } }),
    });
    await expect(syncArtwork(home, { releaseClient: { fetcher: stub429.fetcher } })).rejects.toThrow(
      /请求次数已达上限/,
    );
    expect((await readArtworkState(home))?.current).toBe(base.dirName);
  });

  it("handles persisted --pin, envPin override without overwriting pin, unpin, and rollback", async () => {
    const home = join(freshDir(), "artwork");
    const stub = createReleaseStub({
      releases: [
        { tag: G1_TAG, dir: G1_DIR },
        { tag: G2_TAG, dir: G2_DIR },
      ],
    });

    const pinned = await syncArtwork(home, { pin: G1_TAG, releaseClient: { fetcher: stub.fetcher } });
    expect(pinned.tag).toBe(G1_TAG);
    expect((await readArtworkState(home))?.pin).toBe(G1_TAG);

    // envPin selects G2 without overwriting persisted state.pin (G1_TAG).
    const envOverridden = await syncArtwork(home, {
      envPin: G2_TAG,
      releaseClient: { fetcher: stub.fetcher },
    });
    expect(envOverridden.tag).toBe(G2_TAG);
    const afterEnv = await readArtworkState(home);
    expect(afterEnv?.current).toBe(envOverridden.dirName);
    expect(afterEnv?.previous).toBe(pinned.dirName);
    expect(afterEnv?.pin).toBe(G1_TAG);

    // Rollback switches current back to G1.
    const rolled = await rollbackArtworkStore(home);
    expect(rolled.current).toBe(pinned.dirName);
    expect(rolled.previous).toBe(envOverridden.dirName);

    // Unpin clears persisted pin and upgrades to G2.
    const unpinned = await syncArtwork(home, { unpin: true, releaseClient: { fetcher: stub.fetcher } });
    expect(unpinned.tag).toBe(G2_TAG);
    expect((await readArtworkState(home))?.pin).toBeNull();
  });

  it("runs artwork CLI subcommands end-to-end without network", async () => {
    const root = freshDir();
    const home = join(root, "artwork");
    const storyHome = join(root, "reading");
    const env = { EF_ARTWORK_HOME: home, EF_STORY_HOME: storyHome, EF_ARTWORK_MODE: "sync" };
    const stub = createReleaseStub({
      releases: [
        { tag: G1_TAG, dir: G1_DIR },
        { tag: G2_TAG, dir: G2_DIR },
      ],
    });
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runArtworkCommand(
        argv,
        { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) },
        { env, fetcher: stub.fetcher },
      );
      return { code, out: out.join("\n"), err: err.join("\n") };
    };

    expect((await run(["help"])).code).toBe(0);
    expect((await run(["status"])).out).toContain("未安装");
    expect((await run(["sync", "--pin", G1_TAG])).code).toBe(0);
    expect((await run(["sync", "--unpin"])).code).toBe(0);
    expect((await run(["verify", "--deep"])).code).toBe(0);

    const exportPath = join(root, "out", "portrait.webp");
    const exp = await run([
      "export",
      "art:character:portrait:chr_0000_fixture",
      "--variant",
      "large",
      "--out",
      exportPath,
    ]);
    expect(exp.code).toBe(0);
    expect(existsSync(exportPath)).toBe(true);

    expect((await run(["rollback"])).code).toBe(0);
    expect((await run(["prune", "--dry-run"])).code).toBe(0);
    expect((await run(["status"])).out).toContain(G1_TAG);
  });
});
