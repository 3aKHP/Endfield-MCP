import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { ArtworkAccess, evaluatePairingStatus } from "../../src/artwork/access.js";
import {
  ARTWORK_FILES,
  ARTWORK_SCHEMA,
  artworkTag,
  parseArtworkIndex,
  parseArtworkManifest,
  type ArtworkEntry,
} from "../../src/artwork/contract.js";
import { projectDocumentOutput } from "../../src/artwork/projection.js";
import { pruneArtworkStore } from "../../src/artwork/prune.js";
import {
  assertSafeExportDestination,
  collectSyncedObjects,
  ensureArtworkStoreLayout,
  loadInstalledGeneration,
  objectPathFor,
  readArtworkState,
  resolvePinnedGenerationDirNames,
  writeArtworkStateAtomic,
  type InstalledArtworkGeneration,
} from "../../src/artwork/store.js";
import { importArtwork, syncArtwork } from "../../src/artwork/sync.js";
import { planCasAcquisition } from "../../src/artwork/syncPlan.js";
import { bindTextStore } from "../../src/data/texts.js";
import {
  bindWorldviewStore,
  getLoreContentId,
  readLoreDocument,
} from "../../src/data/worldview.js";
import type { JsonStore } from "../../src/data/stores.js";
import { ReadingAccess, UnavailableError } from "../../src/reading/access.js";
import { READING_FILES } from "../../src/reading/contract.js";
import { readDocument } from "../../src/reading/queries/document.js";
import { installCandidate, pruneGenerations } from "../../src/reading/storeWriter.js";
import { healthOf } from "../../src/server.js";
import { StoreKindMismatchError, assertStoreKind } from "../../src/store/storeKind.js";
import {
  containsHostPath,
  sanitizeHttpErrorMessage,
  withTool,
} from "../../src/tools/toolRuntime.js";
import { buildPackage, openPackage, rmTemp, tempDir } from "../reading/helpers.js";

const FIXTURE_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");
const G1_DIR = join(FIXTURE_ROOT, "g1");
const G2_DIR = join(FIXTURE_ROOT, "g2");
const G1_TAG = "artwork-initial_1000-1_main_1000-1-r1";
const G2_TAG = "artwork-initial_1000-2_main_1000-2-r1";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmTemp(d);
});

function makeSandbox(prefix = "ef-art-hardening-"): string {
  const d = tempDir(prefix);
  dirs.push(d);
  return d;
}

function createReleaseStub(opts: {
  releases: Array<{ tag: string; dir: string }>;
  failAsset?: (tag: string, name: string) => Response | null | Promise<Response | null>;
}): { fetcher: typeof fetch } {
  const byTag = new Map(opts.releases.map((r) => [r.tag, r.dir]));
  const fetcher = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/releases?per_page=")) {
      const payload = opts.releases.map((r) => ({
        tag_name: r.tag,
        draft: false,
        prerelease: false,
        assets: readdirSync(r.dir).map((name) => ({
          name,
          size: readFileSync(join(r.dir, name)).length,
          browser_download_url: `https://github.com/3aKHP/endfield-data-pipeline/releases/download/${r.tag}/${name}`,
        })),
      }));
      return new Response(JSON.stringify(payload), { status: 200 });
    }
    const m = /\/releases\/download\/([^/]+)\/([^/?#]+)$/.exec(url);
    if (!m) return new Response("not found", { status: 404 });
    const [, tag, name] = m;
    const injected = await opts.failAsset?.(tag!, name!);
    if (injected) return injected;
    const dir = byTag.get(tag!);
    if (!dir || !existsSync(join(dir, name!))) return new Response("missing", { status: 404 });
    return new Response(readFileSync(join(dir, name!)), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetcher };
}

describe("final review surgical hardening regressions", () => {
  test("B2: corrupt or missing manifest in pinned generation throws in strict mode and aborts prune", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    const g1 = await importArtwork(home, G1_DIR);
    const g2 = await importArtwork(home, G2_DIR);
    const state = (await readArtworkState(home))!;
    await writeArtworkStateAtomic(home, { ...state, current: g2.dirName, previous: null, pin: g1.tag });

    const manifestPath = join(home, "generations", g1.dirName, ARTWORK_FILES.manifest);
    writeFileSync(manifestPath, "{corrupt-json");
    await expect(resolvePinnedGenerationDirNames(home, g1.tag, { strict: true })).rejects.toThrow(/manifest/);
    const abortedCorrupt = await pruneArtworkStore(home);
    expect(abortedCorrupt.aborted).toBe(true);
    expect(existsSync(join(home, "generations", g1.dirName))).toBe(true);

    rmSync(manifestPath);
    await expect(resolvePinnedGenerationDirNames(home, g1.tag, { strict: true })).rejects.toThrow(/manifest/);
    await writeArtworkStateAtomic(home, { ...state, current: g2.dirName, previous: null, pin: null });
    const abortedMissing = await pruneArtworkStore(home, { envPin: g1.tag });
    expect(abortedMissing.aborted).toBe(true);
    expect(existsSync(join(home, "generations", g1.dirName))).toBe(true);
  });

  test.skipIf(process.platform === "win32")(
    "B1/B2: non-ENOENT I/O error on missing-state quarantine guard propagates instead of returning empty",
    async () => {
      const root = makeSandbox();
      const home = join(root, "artwork");
      await ensureArtworkStoreLayout(home);
      const qDir = join(home, "quarantine");
      chmodSync(qDir, 0o000);
      try {
        await expect(pruneArtworkStore(home)).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        chmodSync(qDir, 0o700);
      }
    },
  );

  test("B3: legacy story store rejects symlink pointers, lone lock/, and arbitrary files in lock/ or leases/", async () => {
    const root = makeSandbox();
    const targetFile = join(root, "real-pointer");
    writeFileSync(targetFile, `${"a".repeat(64)}\n`);

    const symCur = join(root, "sym-current");
    mkdirSync(symCur, { recursive: true });
    symlinkSync(targetFile, join(symCur, "current"));
    await expect(assertStoreKind(symCur, "story", { allowLegacyStory: true })).rejects.toBeInstanceOf(
      StoreKindMismatchError,
    );

    const loneLock = join(root, "lone-lock");
    mkdirSync(join(loneLock, "lock"), { recursive: true });
    await expect(assertStoreKind(loneLock, "story", { allowLegacyStory: true })).rejects.toBeInstanceOf(
      StoreKindMismatchError,
    );

    const onlyGen = join(root, "only-gen");
    mkdirSync(join(onlyGen, "generations"), { recursive: true });
    await expect(assertStoreKind(onlyGen, "story", { allowLegacyStory: true })).rejects.toBeInstanceOf(
      StoreKindMismatchError,
    );

    const badLockFile = join(root, "bad-lock-file");
    mkdirSync(join(badLockFile, "generations"), { recursive: true });
    mkdirSync(join(badLockFile, "staging"), { recursive: true });
    mkdirSync(join(badLockFile, "lock"), { recursive: true });
    writeFileSync(join(badLockFile, "lock", "unrelated.txt"), "keep");
    await expect(assertStoreKind(badLockFile, "story", { allowLegacyStory: true })).rejects.toBeInstanceOf(
      StoreKindMismatchError,
    );

    const badLeasesFile = join(root, "bad-leases-file");
    mkdirSync(join(badLeasesFile, "generations"), { recursive: true });
    mkdirSync(join(badLeasesFile, "staging"), { recursive: true });
    mkdirSync(join(badLeasesFile, "leases"), { recursive: true });
    writeFileSync(join(badLeasesFile, "leases", "unrelated.txt"), "keep");
    await expect(assertStoreKind(badLeasesFile, "story", { allowLegacyStory: true })).rejects.toBeInstanceOf(
      StoreKindMismatchError,
    );

    const validLockLegacy = join(root, "valid-lock-legacy");
    mkdirSync(join(validLockLegacy, "generations"), { recursive: true });
    mkdirSync(join(validLockLegacy, "staging"), { recursive: true });
    mkdirSync(join(validLockLegacy, "lock"), { recursive: true });
    writeFileSync(join(validLockLegacy, "lock", "owner"), JSON.stringify({ pid: 999999, at: Date.now() }));
    await expect(
      assertStoreKind(validLockLegacy, "story", { allowLegacyStory: true }),
    ).resolves.toBeUndefined();
  });

  test("B3/B4 & B7: deep CAS verified before exposing generation dir; concurrent includeOriginal preserved on --replace-groups", async () => {
    const root = makeSandbox();
    // B3/B4: corrupt a reusable CAS object mid-sync so deep verify fails BEFORE exposing a new dir under generations/.
    const b4Home = join(root, "b4-artwork");
    const g1Base = await importArtwork(b4Home, G1_DIR, { groups: ["character"] });
    const g1Loaded = (await loadInstalledGeneration(b4Home, g1Base.dirName))!;
    const firstObj = [...collectSyncedObjects(g1Loaded).values()][0]!;
    let corrupted = false;
    const corruptStub = createReleaseStub({
      releases: [{ tag: G1_TAG, dir: G1_DIR }],
      failAsset: (_tag, name) => {
        if (!corrupted && name.startsWith("artwork-part-")) {
          corrupted = true;
          writeFileSync(objectPathFor(b4Home, firstObj.sha256, firstObj.mime), "corrupted-bytes");
        }
        return null;
      },
    });
    await expect(
      syncArtwork(b4Home, { groups: ["sns"], releaseClient: { fetcher: corruptStub.fetcher } }),
    ).rejects.toThrow();
    expect(corrupted).toBe(true);
    expect(readdirSync(join(b4Home, "generations"))).toEqual([g1Base.dirName]);

    // B7: concurrent --original upgrade during --replace-groups MUST abort cleanly instead of clobbering includeOriginal to false.
    const b7Home = join(root, "b7-artwork");
    const g12Stub = createReleaseStub({
      releases: [
        { tag: G1_TAG, dir: G1_DIR },
        { tag: G2_TAG, dir: G2_DIR },
      ],
    });
    await syncArtwork(b7Home, { groups: ["character"], releaseClient: { fetcher: g12Stub.fetcher } });
    let injectedOrig = false;
    const racingReplace = createReleaseStub({
      releases: [
        { tag: G1_TAG, dir: G1_DIR },
        { tag: G2_TAG, dir: G2_DIR },
      ],
      failAsset: async (_tag, name) => {
        if (!injectedOrig && name.startsWith("artwork-part-")) {
          injectedOrig = true;
          await syncArtwork(b7Home, { includeOriginal: true, releaseClient: { fetcher: g12Stub.fetcher } });
        }
        return null;
      },
    });
    await expect(
      syncArtwork(b7Home, {
        groups: ["sns"],
        replaceGroups: true,
        releaseClient: { fetcher: racingReplace.fetcher },
      }),
    ).rejects.toThrow(/并发写入导致订阅范围发生变化/);
    expect(injectedOrig).toBe(true);
    expect((await readArtworkState(b7Home))?.subscriptions.includeOriginal).toBe(true);
  });

  test("B6: story store validates generation symlinks before stampRetirement and replaceMetadataPair writes", async () => {
    const root = makeSandbox();
    const storyHome = join(root, "story");
    const pkg1Dir = join(root, "pkg-r1");
    const pkg2Dir = join(root, "pkg-r2");
    buildPackage(pkg1Dir, { revision: 1 });
    buildPackage(pkg2Dir, { revision: 2 });
    const installed = await installCandidate(storyHome, async () => pkg1Dir);
    const snap = installed.info.snapshot;
    const genDir = join(storyHome, "generations", snap);
    const outside = join(root, "outside-gen");
    cpSync(genDir, outside, { recursive: true });
    rmSync(genDir, { recursive: true, force: true });
    symlinkSync(outside, genDir, "dir");

    // 1) replaceMetadataPair path: installing r2 for same snapshot must reject symlink BEFORE modifying manifest!
    const outsideManifestBefore = readFileSync(join(outside, READING_FILES.manifest), "utf8");
    await expect(installCandidate(storyHome, async () => pkg2Dir)).rejects.toBeInstanceOf(
      StoreKindMismatchError,
    );
    expect(readFileSync(join(outside, READING_FILES.manifest), "utf8")).toBe(outsideManifestBefore);

    // 2) stampRetirement path: clear current pointer so stampRetirement would otherwise stamp retiredAt into outside/meta.json!
    writeFileSync(join(storyHome, "current"), `${"0".repeat(64)}\n`);
    const outsideMetaBefore = readFileSync(join(outside, "meta.json"), "utf8");
    await expect(pruneGenerations(storyHome)).rejects.toBeInstanceOf(StoreKindMismatchError);
    expect(readFileSync(join(outside, "meta.json"), "utf8")).toBe(outsideMetaBefore);
  });

  test("B8: HTTP path redaction covers CJK brackets, unseparated CJK/path, ordinary errors, and /health", async () => {
    const leakSamples = [
      "无法打开「/用户/私人 目录/db.sqlite」",
      "打开/home/user/db.sqlite失败",
      "read:/workspace/private/thing",
      "C:/Users/Fred/db.sqlite",
    ];
    for (const s of leakSamples) {
      expect(containsHostPath(s)).toBe(true);
      const out = sanitizeHttpErrorMessage(s);
      expect(out).not.toMatch(/用户|db\.sqlite|\/home\/|private|Fred/);
      expect(out).toContain("服务端日志");
    }
    expect(containsHostPath("文本/图片格式不支持")).toBe(false);
    expect(containsHostPath("请求 https://endfield.wiki.gg/api.php 超时")).toBe(false);

    const prev = process.env.EF_TRANSPORT;
    process.env.EF_TRANSPORT = "http";
    try {
      for (const err of [
        new Error("打开「/用户/私人 目录/db.sqlite」失败"),
        new UnavailableError("无法读取「/用户/私人 目录/db.sqlite」", null),
      ]) {
        const res = await withTool("ef_test", () => {
          throw err;
        })({});
        expect(res.isError).toBe(true);
        const text = res.content[0]?.type === "text" ? res.content[0].text : "";
        expect(text).not.toMatch(/用户|私人|db\.sqlite/);
        expect(text).toContain("服务端日志");
      }
    } finally {
      if (prev === undefined) delete process.env.EF_TRANSPORT;
      else process.env.EF_TRANSPORT = prev;
    }

    const report = healthOf(
      ReadingAccess.unavailable("EF_STORY_DB 指向的数据库不可用：无法打开「/用户/私人 目录/db.sqlite」", null),
    );
    expect(report.status).toBe(503);
    expect(String(report.body.reason)).not.toMatch(/用户|私人|db\.sqlite/);
    expect(String(report.body.reason)).toContain("服务端日志");
  });

  test("S7 & S2: link.db -> real.db protects real.db-wal sidecars; planCasAcquisition rejects CAS symlinks", async () => {
    const root = makeSandbox();
    const realDir = join(root, "real");
    const linkDir = join(root, "link");
    mkdirSync(realDir, { recursive: true });
    mkdirSync(linkDir, { recursive: true });
    const realDb = join(realDir, "real.db");
    const linkDb = join(linkDir, "link.db");
    writeFileSync(realDb, "sqlite");
    symlinkSync(realDb, linkDb);

    for (const target of [
      realDb,
      `${realDb}-wal`,
      `${realDb}-shm`,
      `${realDb}-journal`,
      `${linkDb}-wal`,
      `${linkDb}-shm`,
      `${linkDb}-journal`,
    ]) {
      await expect(assertSafeExportDestination(target, [], linkDb)).rejects.toThrow(/不能覆盖/);
    }
    await expect(
      assertSafeExportDestination(join(realDir, "safe-export.webp"), [], linkDb),
    ).resolves.toBe(join(realDir, "safe-export.webp"));

    // S2: symlinked CAS object file rejected during planCasAcquisition!
    const home = join(root, "artwork-s2");
    await ensureArtworkStoreLayout(home);
    const index = parseArtworkIndex(
      JSON.parse(gunzipSync(readFileSync(join(G1_DIR, ARTWORK_FILES.indexGzip))).toString("utf8")),
    );
    const first = index.artworks[0]!.variants.preview;
    const objPath = objectPathFor(home, first.sha256, first.mime);
    mkdirSync(join(home, "objects", first.sha256.slice(0, 2)), { recursive: true });
    symlinkSync(realDb, objPath);
    await expect(
      planCasAcquisition(home, index, [{ group: index.artworks[0]!.group, variant: "preview" }]),
    ).rejects.toBeInstanceOf(StoreKindMismatchError);
  });

  test("S3 & S4: lore WeakMap keeps contentId absent in JSON; manifest requires 5 groups & digest-first conflict beats snapshot match", async () => {
    const root = makeSandbox();
    const opened = await openPackage(join(root, "reading-s3"));
    try {
      const memStore: JsonStore = {
        snapshot: opened.reader.snapshot,
        has: (rel) =>
          rel === "RichContentTable.json" ||
          rel === "prts/PrtsAllItem.json" ||
          rel === "prts/PrtsFirstLv.json" ||
          rel === "prts/PrtsCategory.json" ||
          rel === "wiki/WikiEntryDataTable.json" ||
          rel === "wiki/WikiGroupTable.json" ||
          rel === "tables/TextTable.json" ||
          rel === "tables/I18nTextTable_CN.json",
        readJson: <T,>(rel: string): T => {
          const map: Record<string, unknown> = {
            "tables/TextTable.json": { "100": "100" },
            "tables/I18nTextTable_CN.json": { "100": "正文 <image>reading_fixture_tag</image>" },
            "RichContentTable.json": {
              rc_fixture_2: {
                title: { id: "0", text: "测试文献" },
                contentList: [{ content: { id: "0", text: "正文 <image>reading_fixture_tag</image>" } }],
              },
            },
            "prts/PrtsAllItem.json": {
              prts_test_1: {
                id: "prts_test_1",
                name: { id: "0", text: "测试文献" },
                type: "document",
                firstLvId: "grp_1",
                order: 1,
                desc: { id: "0", text: "" },
                contentId: "rc_fixture_2",
              },
            },
            "prts/PrtsFirstLv.json": {
              grp_1: { firstLvId: "grp_1", categoryId: "cat_1", name: { id: "0", text: "组" }, itemIds: ["prts_test_1"] },
            },
            "prts/PrtsCategory.json": { cat_1: { id: "cat_1", name: { id: "0", text: "类" }, order: 1 } },
            "wiki/WikiEntryDataTable.json": {},
            "wiki/WikiGroupTable.json": {},
          };
          return map[rel] as T;
        },
        readJsonInt64Safe: <T,>(rel: string): T => memStore.readJson<T>(rel),
      };
      bindTextStore(memStore);
      bindWorldviewStore(memStore);

      const view = readLoreDocument("prts_test_1")!;
      expect("contentId" in view).toBe(false);
      expect(getLoreContentId(view)).toBe("rc_fixture_2");

      const reading = ReadingAccess.ready(opened.reader, null, 0);
      const docRes = readDocument(reading, { kind: "lore", target: "prts_test_1", lang: "CN", offset: 0 });
      expect("contentId" in docRes).toBe(false);
      expect(JSON.stringify(docRes)).not.toContain("contentId");
      expect(getLoreContentId(docRes)).toBe("rc_fixture_2");

      const stubHit = { id: "art:reading:illustration:scoped_weakmap", title: "弱映射配图", variantHint: null, sequence: null } as unknown as ArtworkEntry;
      const stubArt = {
        status: { state: "ready" },
        pairingStatus: "verified",
        findReadingByKeyAndTag: () => [],
        findReadingByRichContentAndTag: (rc: string, tag: string) =>
          rc === "rc_fixture_2" && tag === "reading_fixture_tag" ? [stubHit] : [],
        findReadingByRawTag: () => [],
      } as unknown as ArtworkAccess;
      expect(projectDocumentOutput(docRes, docRes.markdown!, stubArt)).toContain(stubHit.id);
    } finally {
      opened.reader.close();
    }

    // S4: validateManifest enforces all 5 required index groups; evaluatePairingStatus checks digests BEFORE readingSnapshot!
    const rawManifest = JSON.parse(readFileSync(join(G1_DIR, ARTWORK_FILES.manifest), "utf8"));
    const reducedGroups = rawManifest.readingPairing.matchedIndexGroups.slice(0, 4);
    const reducedDigests = Object.fromEntries(
      reducedGroups.map((g: string) => [g, rawManifest.readingPairing.indexDigests[g]]),
    );
    expect(() =>
      parseArtworkManifest({
        ...rawManifest,
        readingPairing: {
          ...rawManifest.readingPairing,
          matchedIndexGroups: reducedGroups,
          indexDigests: reducedDigests,
        },
      }),
    ).toThrow(/缺少必需的比对分组/);

    const manifest = parseArtworkManifest(rawManifest);
    const gen: InstalledArtworkGeneration = {
      dirName: "g1",
      dir: G1_DIR,
      tag: artworkTag(manifest.versions.res, manifest.revision),
      generation: manifest.generation,
      manifest,
      index: parseArtworkIndex(
        JSON.parse(gunzipSync(readFileSync(join(G1_DIR, ARTWORK_FILES.indexGzip))).toString("utf8")),
      ),
      coverage: JSON.parse(readFileSync(join(G1_DIR, ARTWORK_FILES.coverage), "utf8")),
      synced: { schema: ARTWORK_SCHEMA, generation: manifest.generation, tag: G1_TAG, entries: [] },
    };
    const badIndexes = {
      ...manifest.readingPairing.indexDigests,
      [manifest.readingPairing.matchedIndexGroups[0]!]: "f".repeat(64),
    };
    expect(
      evaluatePairingStatus(gen, {
        snapshot: manifest.readingPairing.readingSnapshot,
        indexes: badIndexes,
      }),
    ).toBe("conflict");
  });
});
