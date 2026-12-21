import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
import { rmTemp, tempDir } from "../reading/helpers.js";

const G1_DIR = join(import.meta.dir, "..", "fixtures", "artwork", "g1");
const G1_TAG = "artwork-initial_1000-1_main_1000-1-r1";

const temps: string[] = [];
function freshDir(): string {
  const dir = tempDir("ef-art-anchor-");
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmTemp(temps.pop()!);
});

function createG1Fetcher(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname === "api.github.com") {
      const assets = readdirSync(G1_DIR)
        .sort()
        .map((name) => ({
          name,
          size: readFileSync(join(G1_DIR, name)).length,
          browser_download_url: `https://github.com/${DEFAULT_ARTWORK_REPO}/releases/download/${G1_TAG}/${name}`,
        }));
      return new Response(
        JSON.stringify([{ tag_name: G1_TAG, draft: false, prerelease: false, assets }]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const name = url.pathname.split("/").pop()!;
    return new Response(readFileSync(join(G1_DIR, name)), { status: 200 });
  }) as unknown as typeof fetch;
}

describe("artwork first-release anchor", () => {
  it("pins the verified r1 tag and 64-hex manifest SHA-256", () => {
    expect(FIRST_ARTWORK_RELEASE.repo).toBe(DEFAULT_ARTWORK_REPO);
    expect(FIRST_ARTWORK_RELEASE.tag).toBe(
      "artwork-initial_12641590-7_main_12641590-7-r1",
    );
    expect(FIRST_ARTWORK_RELEASE.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(artworkAnchorReady()).toBe(true);
    expect(
      artworkAnchorReady({ repo: DEFAULT_ARTWORK_REPO, tag: null, manifestSha256: null }),
    ).toBe(false);
  });

  it("enforces exact manifest SHA-256 on the anchored (repo, tag) and allows subsequent releases", () => {
    const manifestBytes = readFileSync(join(G1_DIR, ARTWORK_FILES.manifest));
    const expectedSha = sha256Hex(manifestBytes);
    const anchor = {
      repo: DEFAULT_ARTWORK_REPO,
      tag: G1_TAG,
      manifestSha256: expectedSha,
    };

    expect(() =>
      assertAnchoredArtworkManifest(DEFAULT_ARTWORK_REPO, G1_TAG, manifestBytes, anchor),
    ).not.toThrow();

    expect(() =>
      assertAnchoredArtworkManifest(
        DEFAULT_ARTWORK_REPO,
        G1_TAG,
        new Uint8Array([...manifestBytes, 0x20]),
        anchor,
      ),
    ).toThrow(/首发图片锚点.*校验失败/);

    // Different release tag or custom repo is not bound to the first-release anchor.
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

  it("rejects tampered anchored manifest during syncArtwork without mutating store and reports anchor in status", async () => {
    const root = freshDir();
    const home = join(root, "artwork");
    const storyHome = join(root, "reading");
    const fetcher = createG1Fetcher();

    await expect(
      syncArtwork(home, {
        storyHome,
        releaseClient: { fetcher },
        anchor: {
          repo: DEFAULT_ARTWORK_REPO,
          tag: G1_TAG,
          manifestSha256: "0".repeat(64),
        },
      }),
    ).rejects.toThrow(/首发图片锚点.*校验失败/);
    expect(await readArtworkState(home)).toBeNull();
    expect(existsSync(join(home, "generations"))).toBe(true);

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
});
