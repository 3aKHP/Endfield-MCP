import { afterEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FIRST_ARTWORK_RELEASE,
  artworkAnchorReady,
  assertAnchoredArtworkManifest,
} from "../../src/artwork/anchor.js";
import { sha256Hex } from "../../src/artwork/canonical.js";
import { runArtworkCommand } from "../../src/artwork/cli.js";
import { ARTWORK_FILES } from "../../src/artwork/contract.js";
import { DEFAULT_ARTWORK_REPO } from "../../src/artwork/release.js";
import { readArtworkState } from "../../src/artwork/store.js";
import { syncArtwork } from "../../src/artwork/sync.js";
import { GenerationStore } from "../../src/reading/store.js";
import { installCandidate } from "../../src/reading/storeWriter.js";
import { buildPackage, rmTemp, selectedVariant, tempDir } from "../reading/helpers.js";

const G1_DIR = join(import.meta.dir, "..", "fixtures", "artwork", "g1");
const G1_TAG = "artwork-initial_1000-1_main_1000-1-r1";
const G2_DIR = join(import.meta.dir, "..", "fixtures", "artwork", "g2");
const G2_TAG = "artwork-initial_1000-2_main_1000-2-r1";
const EXPECTED_R1_MANIFEST_SHA256 =
  "5e06fb12deacef44297f3995083a64a83baef5175540a1106d9e773f39339953";

const temps: string[] = [];
function freshDir(): string {
  const dir = tempDir("ef-art-anchor-");
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmTemp(temps.pop()!);
});

function createRecordingFetcher(
  releases: Array<{ tag: string; dir: string }>,
  repo = DEFAULT_ARTWORK_REPO,
) {
  const byTag = new Map(releases.map((r) => [r.tag, r.dir]));
  const fetchedAssets: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname === "api.github.com") {
      const body = releases.map((r) => ({
        tag_name: r.tag,
        draft: false,
        prerelease: false,
        assets: readdirSync(r.dir)
          .sort()
          .map((name) => ({
            name,
            size: readFileSync(join(r.dir, name)).length,
            browser_download_url: `https://github.com/${repo}/releases/download/${r.tag}/${name}`,
          })),
      }));
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const parts = url.pathname.split("/");
    const name = parts.pop()!;
    const tag = parts.pop()!;
    fetchedAssets.push(name);
    const dir = byTag.get(tag);
    if (!dir) return new Response("not found", { status: 404 });
    return new Response(readFileSync(join(dir, name)), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetcher, fetchedAssets };
}

describe("artwork first-release anchor", () => {
  it("pins the exact accepted r1 tag and manifest SHA-256", () => {
    expect(FIRST_ARTWORK_RELEASE.repo).toBe(DEFAULT_ARTWORK_REPO);
    expect(FIRST_ARTWORK_RELEASE.tag).toBe(
      "artwork-initial_12641590-7_main_12641590-7-r1",
    );
    expect(FIRST_ARTWORK_RELEASE.manifestSha256).toBe(EXPECTED_R1_MANIFEST_SHA256);
    expect(artworkAnchorReady()).toBe(true);
    expect(
      artworkAnchorReady({ repo: DEFAULT_ARTWORK_REPO, tag: null, manifestSha256: null }),
    ).toBe(false);
  });

  it("enforces manifest SHA-256 case-insensitively on GitHub repo identifiers and skips other tags/repos", () => {
    const manifestBytes = readFileSync(join(G1_DIR, ARTWORK_FILES.manifest));
    const expectedSha = sha256Hex(manifestBytes);
    const anchor = {
      repo: DEFAULT_ARTWORK_REPO,
      tag: G1_TAG,
      manifestSha256: expectedSha,
    };

    for (const repoVariant of [
      DEFAULT_ARTWORK_REPO,
      DEFAULT_ARTWORK_REPO.toLowerCase(),
      DEFAULT_ARTWORK_REPO.toUpperCase(),
      "3akhp/Endfield-Data-Pipeline",
    ]) {
      expect(() =>
        assertAnchoredArtworkManifest(repoVariant, G1_TAG, manifestBytes, anchor),
      ).not.toThrow();
      expect(() =>
        assertAnchoredArtworkManifest(
          repoVariant,
          G1_TAG,
          new Uint8Array([...manifestBytes, 0x20]),
          anchor,
        ),
      ).toThrow(/首发图片锚点.*校验失败/);
    }

    // Different release tag or genuinely different repo is not bound to the first-release anchor.
    expect(() =>
      assertAnchoredArtworkManifest(
        DEFAULT_ARTWORK_REPO,
        "artwork-initial_1000-1_main_1000-1-r2",
        new Uint8Array([1, 2, 3]),
        anchor,
      ),
    ).not.toThrow();
    expect(() =>
      assertAnchoredArtworkManifest(
        "other/repo",
        G1_TAG,
        new Uint8Array([1, 2, 3]),
        anchor,
      ),
    ).not.toThrow();
  });

  it("aborts immediately after manifest download on mismatch (incl. lowercase --repo), preserves existing state, and reports anchor in status", async () => {
    const root = freshDir();
    const home = join(root, "artwork");
    const storyHome = join(root, "reading");

    // 1. Empty store + lowercase repo spelling must reject right after manifest download (no coverage/index/parts).
    const emptyStub = createRecordingFetcher(
      [{ tag: G1_TAG, dir: G1_DIR }],
      DEFAULT_ARTWORK_REPO.toLowerCase(),
    );
    await expect(
      syncArtwork(home, {
        repo: DEFAULT_ARTWORK_REPO.toLowerCase(),
        storyHome,
        releaseClient: { fetcher: emptyStub.fetcher },
        anchor: {
          repo: DEFAULT_ARTWORK_REPO,
          tag: G1_TAG,
          manifestSha256: "0".repeat(64),
        },
      }),
    ).rejects.toThrow(/首发图片锚点.*校验失败/);
    expect(emptyStub.fetchedAssets).toEqual([ARTWORK_FILES.manifest]);
    expect(await readArtworkState(home)).toBeNull();

    // 2. Existing installed store must keep current pointer and subscriptions intact on anchored mismatch.
    const goodStub = createRecordingFetcher([{ tag: G1_TAG, dir: G1_DIR }]);
    const installed = await syncArtwork(home, {
      storyHome,
      groups: ["character"],
      releaseClient: { fetcher: goodStub.fetcher },
    });
    const stateBefore = await readArtworkState(home);
    expect(stateBefore?.current).toBe(installed.dirName);

    const tamperG2Stub = createRecordingFetcher([
      { tag: G1_TAG, dir: G1_DIR },
      { tag: G2_TAG, dir: G2_DIR },
    ]);
    await expect(
      syncArtwork(home, {
        repo: DEFAULT_ARTWORK_REPO.toUpperCase(),
        storyHome,
        groups: ["character", "sns"],
        releaseClient: { fetcher: tamperG2Stub.fetcher },
        anchor: {
          repo: DEFAULT_ARTWORK_REPO,
          tag: G2_TAG,
          manifestSha256: "f".repeat(64),
        },
      }),
    ).rejects.toThrow(/首发图片锚点.*校验失败/);
    expect(tamperG2Stub.fetchedAssets).toEqual([ARTWORK_FILES.manifest]);
    expect(await readArtworkState(home)).toEqual(stateBefore);

    // 3. CLI status surfaces the production r1 anchor.
    const out: string[] = [];
    const code = await runArtworkCommand(
      ["status"],
      { stdout: (s) => void out.push(s), stderr: () => {} },
      { env: { EF_ARTWORK_HOME: home, EF_STORY_HOME: storyHome, EF_ARTWORK_MODE: "sync" } },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join("\n")) as {
      anchor: { tag: string | null; ready: boolean };
    };
    expect(parsed.anchor).toEqual({
      tag: FIRST_ARTWORK_RELEASE.tag,
      ready: true,
    });
  });

  it("ignores stray regular files inside story store generations/ during preflightGenerationSymlinks", async () => {
    const root = freshDir();
    const storyHome = join(root, "reading");
    const pkg1Dir = join(root, "pkg1");
    const pkg2Dir = join(root, "pkg2");
    buildPackage(pkg1Dir, { selected: selectedVariant(1), revision: 1 });
    const m2 = buildPackage(pkg2Dir, { selected: selectedVariant(2), revision: 1 });
    const store = new GenerationStore(storyHome);

    await installCandidate(storyHome, async () => pkg1Dir);
    // Drop a stray regular file directly inside generations/ — must not cause ENOTDIR on next install/retirement.
    writeFileSync(join(storyHome, "generations", "stray-note.txt"), "keep-out");
    const res2 = await installCandidate(storyHome, async () => pkg2Dir);
    expect(res2.changed).toBe(true);
    expect((await store.current())?.snapshot).toBe(m2.snapshot);
  });
});
