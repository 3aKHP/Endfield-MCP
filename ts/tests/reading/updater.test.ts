import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  FIXTURE_TAG,
  buildPackage,
  copyFixture,
  readPackage,
  rmTemp,
  selectedVariant,
  sha256,
  tempDir,
} from "./helpers.js";
import { GenerationStore } from "../../src/reading/store.js";
import { installFirst, update } from "../../src/reading/updater.js";

// A fake GitHub: release listing plus asset downloads, all in process.
const REPO = "owner/repo";
const A = { tag: FIXTURE_TAG, res: "fixture_1_main_1" };
const B = { tag: "reading-fixture_2_main_1-r1", res: "fixture_2_main_1" };
const D = { tag: "reading-fixture_2_main_1-r2", res: "fixture_2_main_1" };

interface Listing {
  tag: string;
  dir?: string;
  assets?: string[];
  sizes?: Record<string, number>;
}

function fakeGitHub(listing: Listing[], options: { order?: "reverse" } = {}) {
  const calls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (url.hostname === "api.github.com") {
      const all = listing.map((item) => {
        const files = item.dir ? readPackage(item.dir) : {};
        const names = item.assets ?? Object.keys(files);
        return {
          tag_name: item.tag,
          draft: false,
          prerelease: false,
          assets: names.map((name) => ({
            name,
            size: item.sizes?.[name] ?? files[name]?.length ?? 0,
            browser_download_url: `https://github.example/${REPO}/releases/download/${encodeURIComponent(item.tag)}/${name}`,
          })),
        };
      });
      return new Response(
        JSON.stringify(
          options.order === "reverse" ? all.slice().reverse() : all,
        ),
      );
    }
    const m = /^\/owner\/repo\/releases\/download\/([^/]+)\/(.+)$/.exec(
      url.pathname,
    );
    const item = listing.find(
      (i) => i.tag === decodeURIComponent(m?.[1] ?? ""),
    );
    const file = m && item?.dir ? readPackage(item.dir)[m[2]!] : undefined;
    return file ? new Response(file) : new Response("missing", { status: 404 });
  }) as typeof fetch;
  return { calls, fetcher };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmTemp(d);
});
function sandbox(): { dir: string; store: GenerationStore } {
  const dir = tempDir("ef-updater-");
  dirs.push(dir);
  return { dir, store: new GenerationStore(join(dir, "home")) };
}
/** A package directory plus its manifest. */
function pkg(dir: string, options: Parameters<typeof buildPackage>[1] = {}) {
  const path = join(dir, `p${++made}`);
  return { dir: path, manifest: buildPackage(path, options) };
}
let made = 0;
function staging(dir: string): string[] {
  try {
    return readdirSync(join(dir, "home", "staging"));
  } catch {
    return [];
  }
}

describe("release orchestration", () => {
  const noAnchor = { repo: REPO, tag: null, manifestSha256: null };

  test("installs the newest allowed generation, then has nothing to do", async () => {
    const { dir, store } = sandbox();
    const a = { dir: copyFixture(join(dir, "a")) };
    const b = pkg(dir, { selected: selectedVariant(1), res: B.res });
    const d = pkg(dir, {
      selected: selectedVariant(1),
      res: D.res,
      revision: 2,
    });
    const net = fakeGitHub(
      [
        { tag: D.tag, dir: d.dir },
        { tag: A.tag, dir: a.dir },
        { tag: B.tag, dir: b.dir },
      ],
      {
        order: "reverse",
      },
    );

    const first = await update(store, { repo: REPO, fetcher: net.fetcher });
    expect(first.chosen?.tag).toBe(D.tag);
    expect(first.installed?.tag).toBe(D.tag);
    expect(first.changed).toBe(true);
    expect(await store.pointers()).toEqual({
      current: d.manifest.snapshot,
      previous: null,
    });

    const again = await update(store, { repo: REPO, fetcher: net.fetcher });
    expect(again).toMatchObject({
      chosen: null,
      installed: null,
      changed: false,
    });

    // A later revision of an older version never displaces the newer version.
    const late = pkg(dir, {
      selected: selectedVariant(2),
      res: A.res,
      revision: 9,
    });
    const older = fakeGitHub([
      { tag: `reading-${A.res}-r9`, dir: late.dir },
      { tag: D.tag, dir: d.dir },
    ]);
    const result = await update(store, { repo: REPO, fetcher: older.fetcher });
    expect(result.chosen).toBeNull();
    expect((await store.current())?.tag).toBe(D.tag);
    expect(staging(dir)).toEqual([]);
  });

  test("a pin decides the first install, even when newer releases exist", async () => {
    const { dir, store } = sandbox();
    const a = { dir: copyFixture(join(dir, "a")) };
    const b = pkg(dir, { selected: selectedVariant(1), res: B.res });
    const net = fakeGitHub([
      { tag: A.tag, dir: a.dir },
      { tag: B.tag, dir: b.dir },
    ]);
    const info = await installFirst(store, {
      repo: REPO,
      fetcher: net.fetcher,
      anchor: noAnchor,
      pin: { res: A.res, revision: 1 },
    });
    expect(info.tag).toBe(A.tag);
    await expect(
      installFirst(sandbox().store, {
        repo: REPO,
        fetcher: net.fetcher,
        anchor: noAnchor,
        pin: { res: "fixture_9_main_1", revision: 1 },
      }),
    ).rejects.toThrow("不存在");
  });

  test("the first install comes from the anchor and needs no listing", async () => {
    const { dir, store } = sandbox();
    const a = { dir: copyFixture(join(dir, "a")) };
    const digest = sha256(readPackage(a.dir)["endfield.sqlite.manifest.json"]!);
    const net = fakeGitHub([{ tag: A.tag, dir: a.dir }]);
    const info = await installFirst(store, {
      repo: REPO,
      fetcher: net.fetcher,
      anchor: { repo: REPO, tag: A.tag, manifestSha256: digest },
    });
    expect(info.tag).toBe(A.tag);
    expect(net.calls.some((c) => c.startsWith("/repos/"))).toBe(false);
    expect(net.calls).toEqual(
      [
        "endfield.sqlite.manifest.json",
        "endfield.sqlite.coverage.json",
        "endfield.sqlite.gz",
      ].map((name) => `/owner/repo/releases/download/${A.tag}/${name}`),
    );
  });

  test("an anchor digest mismatch stops before the archive is requested", async () => {
    const { dir, store } = sandbox();
    const a = { dir: copyFixture(join(dir, "a")) };
    const net = fakeGitHub([{ tag: A.tag, dir: a.dir }]);
    await expect(
      installFirst(store, {
        repo: REPO,
        fetcher: net.fetcher,
        anchor: { repo: REPO, tag: A.tag, manifestSha256: "0".repeat(64) },
      }),
    ).rejects.toThrow("锚点");
    expect(net.calls).toEqual([
      `/owner/repo/releases/download/${A.tag}/endfield.sqlite.manifest.json`,
    ]);
    expect(await store.list()).toEqual([]);
    expect(staging(dir)).toEqual([]);
  });

  test("without an anchor or a pin nothing is downloaded", async () => {
    const { store } = sandbox();
    const net = fakeGitHub([]);
    await expect(
      installFirst(store, {
        repo: REPO,
        fetcher: net.fetcher,
        anchor: noAnchor,
      }),
    ).rejects.toThrow("story import");
    expect(net.calls).toEqual([]);
  });

  test("a broken download reports a readable failure and leaves the store alone", async () => {
    const { dir, store } = sandbox();
    const a = { dir: copyFixture(join(dir, "a")) };
    const net = fakeGitHub([{ tag: A.tag, dir: a.dir }]);
    const flaky = (async (input: string | URL | Request) => {
      if (String(input).endsWith("endfield.sqlite.gz")) {
        throw new Error("The socket connection was closed unexpectedly");
      }
      return net.fetcher(input);
    }) as typeof fetch;
    await expect(
      update(store, { repo: REPO, fetcher: flaky }),
    ).rejects.toThrow(/下载发布文件中断/);
    expect(await store.list()).toEqual([]);
    expect(await store.pointers()).toEqual({ current: null, previous: null });
    expect(staging(dir)).toEqual([]);
  });

  test("rejects a manifest from another tag, a missing asset and a wrong size", async () => {
    const { dir, store } = sandbox();
    const a = { dir: copyFixture(join(dir, "a")) };
    const names = [
      "endfield.sqlite.manifest.json",
      "endfield.sqlite.coverage.json",
    ];
    const cases: Array<[Listing[], RegExp]> = [
      [[{ tag: `reading-${A.res}-r7`, dir: a.dir }], /不一致/],
      [[{ tag: A.tag, dir: a.dir, assets: names }], /缺少资产/],
      [
        [{ tag: A.tag, dir: a.dir, sizes: { "endfield.sqlite.gz": 1 } }],
        /大小与清单不符/,
      ],
    ];
    for (const [listing, pattern] of cases) {
      const net = fakeGitHub(listing);
      await expect(
        update(store, { repo: REPO, fetcher: net.fetcher }),
      ).rejects.toThrow(pattern);
    }
    expect(await store.list()).toEqual([]);
    expect(await store.pointers()).toEqual({ current: null, previous: null });
    expect(staging(dir)).toEqual([]);
  });
});
