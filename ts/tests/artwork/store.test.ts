import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { downloadAsset, listReleases, readAsset } from "../../src/api/readingRelease.js";
import { ARTWORK_DISK_HEADROOM_BYTES } from "../../src/artwork/constants.js";
import {
  ARTWORK_FILES, ARTWORK_SCHEMA, ARTWORK_VARIANTS, artworkTag,
  parseArtworkCoverage, parseArtworkIndex, parseArtworkManifest, sha256Hex, sliceVerifiedMember,
  type ArtworkManifest, type ArtworkVariantName,
} from "../../src/artwork/contract.js";
import { scanLiveArtworkLeases } from "../../src/artwork/leases.js";
import { pruneArtworkStore } from "../../src/artwork/prune.js";
import {
  TX_INTENT_FILE, assertSafeCasObjectPath, checkArtworkDiskSpace, commitStagedObjectsToCas,
  createImmutableGenerationDirName, createTxDir, ensureArtworkStoreLayout, estimateSyncDiskNeed,
  exportArtworkFromStore, generationDirName, isValidGenerationDirName, loadInstalledGeneration,
  measureArtworkDiskUsage, objectPathFor, objectRelativeKey, readArtworkState, readSyncedManifest,
  resolveEffectiveGenerationDirName, resolvePinnedGenerationDirNames, rollbackArtworkStore,
  stageCasObject, verifyArtworkStore, verifyRequiredCasObjects, writeArtworkStateAtomic,
  writeCasObject, writeTxIntent, type ArtworkStoreState, type ArtworkSyncedFile,
} from "../../src/artwork/store.js";
import { runStoryCommand } from "../../src/reading/cli.js";
import { ensureLayout, storePaths } from "../../src/reading/layout.js";
import { pruneGenerations } from "../../src/reading/storeWriter.js";
import {
  STORE_KIND_FILE, StoreKindMismatchError, assertDistinctStorePaths, assertStoreKind,
} from "../../src/store/storeKind.js";
import { rmTemp, tempDir } from "../reading/helpers.js";

const FIXTURE_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");
const FIXTURE_NAMES = ["g1", "g2", "g3"] as const;
const dirs: string[] = [];

afterEach(() => { for (const d of dirs.splice(0)) rmTemp(d); });

function makeSandbox(prefix = "ef-artwork-store-"): string {
  const d = tempDir(prefix);
  dirs.push(d);
  return d;
}

const FIXTURE_TAG_DIRS = new Map(
  FIXTURE_NAMES.map((name) => {
    const dir = join(FIXTURE_ROOT, name);
    const m = parseArtworkManifest(JSON.parse(readFileSync(join(dir, ARTWORK_FILES.manifest), "utf8")));
    return [artworkTag(m.versions.res, m.revision), dir] as const;
  }),
);

async function installFixtureGen(
  home: string,
  name: "g1" | "g2" | "g3",
  variants: readonly ArtworkVariantName[] = ARTWORK_VARIANTS,
  opts: { immutable?: boolean; dirName?: string; syncedAt?: number } = {},
): Promise<{ dirName: string; tag: string; manifest: ArtworkManifest }> {
  const srcDir = join(FIXTURE_ROOT, name);
  const manifestRaw = readFileSync(join(srcDir, ARTWORK_FILES.manifest));
  const indexRaw = gunzipSync(readFileSync(join(srcDir, ARTWORK_FILES.indexGzip)));
  const coverageRaw = readFileSync(join(srcDir, ARTWORK_FILES.coverage));
  const manifest = parseArtworkManifest(JSON.parse(manifestRaw.toString("utf8")));
  const index = parseArtworkIndex(JSON.parse(indexRaw.toString("utf8")));
  parseArtworkCoverage(JSON.parse(coverageRaw.toString("utf8")));

  const tag = artworkTag(manifest.versions.res, manifest.revision);
  const dirName =
    opts.dirName ??
    (opts.immutable
      ? createImmutableGenerationDirName(tag, manifest.generation)
      : generationDirName(tag, manifest.generation));
  const txDir = await createTxDir(home);
  const partMap = new Map(manifest.parts.map((p) => [p.sha256, p]));
  const partCache = new Map<string, Uint8Array>();
  const scopeStats = new Map<string, { group: string; variant: ArtworkVariantName; count: number; bytes: number }>();

  for (const art of index.artworks) {
    for (const vName of variants) {
      const v = art.variants[vName];
      const part = partMap.get(v.partSha256)!;
      let zipBytes = partCache.get(part.sha256);
      if (!zipBytes) {
        zipBytes = readFileSync(join(FIXTURE_TAG_DIRS.get(part.releaseTag)!, part.asset));
        partCache.set(part.sha256, zipBytes);
      }
      await writeCasObject(home, v.sha256, v.mime, sliceVerifiedMember(zipBytes, v.member, v.offset, v.bytes), txDir);
      const key = `${art.group}:${vName}`;
      const cur = scopeStats.get(key) ?? { group: art.group, variant: vName, count: 0, bytes: 0 };
      cur.count++;
      cur.bytes += v.bytes;
      scopeStats.set(key, cur);
    }
  }
  const genDir = join(home, "generations", dirName);
  mkdirSync(genDir, { recursive: true });
  writeFileSync(join(genDir, ARTWORK_FILES.manifest), manifestRaw);
  writeFileSync(join(genDir, ARTWORK_FILES.index), indexRaw);
  writeFileSync(join(genDir, ARTWORK_FILES.coverage), coverageRaw);
  const ts = opts.syncedAt ?? Date.now();
  const synced: ArtworkSyncedFile = {
    schema: ARTWORK_SCHEMA,
    generation: manifest.generation,
    tag,
    entries: [...scopeStats.values()].map((s) => ({
      group: s.group, variant: s.variant, syncedAt: ts, source: "import", objectCount: s.count, totalBytes: s.bytes,
    })),
  };
  writeFileSync(join(genDir, "synced.json"), JSON.stringify(synced, null, 2));
  return { dirName, tag, manifest };
}

const makeState = (current: string | null, previous: string | null = null, pin: string | null = null): ArtworkStoreState => ({
  schema: ARTWORK_SCHEMA, current, previous, pin,
  subscriptions: { groups: ["character", "sns", "reading"], includeOriginal: true },
  updatedAt: Date.now(),
});

describe("storeKind, path isolation, legacy empty story & symlink guards (B1/B2/B6/Blocking #6)", () => {
  test("rejects mismatch, unmarked non-empty dirs (even with state.json), nested/symlinked roots, and accepts legacy empty story", async () => {
    const root = makeSandbox();
    const storyHome = join(root, "reading");
    const artworkHome = join(root, "artwork");

    await assertDistinctStorePaths(storyHome, artworkHome);
    await ensureArtworkStoreLayout(artworkHome, storyHome);
    expect(readFileSync(join(artworkHome, STORE_KIND_FILE), "utf8").trim()).toBe("artwork");

    // Story layout refuses an artwork directory.
    await expect(ensureLayout(storePaths(artworkHome))).rejects.toBeInstanceOf(StoreKindMismatchError);
    await expect(assertStoreKind(artworkHome, "story", { allowLegacyStory: true })).rejects.toBeInstanceOf(StoreKindMismatchError);

    // Arbitrary non-empty unmarked dir MUST be refused by both artwork and story (never writes .store-kind!).
    const randomDir = join(root, "unrelated");
    mkdirSync(randomDir, { recursive: true });
    writeFileSync(join(randomDir, "notes.txt"), "user-data");
    await expect(assertStoreKind(randomDir, "artwork", { create: true })).rejects.toBeInstanceOf(StoreKindMismatchError);
    await expect(assertStoreKind(randomDir, "story", { create: true, allowLegacyStory: true })).rejects.toBeInstanceOf(StoreKindMismatchError);
    expect(existsSync(join(randomDir, STORE_KIND_FILE))).toBe(false);

    // Unmarked non-empty directory with state.json MUST ALSO be rejected for artwork (B2)!
    const unmarkedArt = join(root, "unmarked-art");
    mkdirSync(unmarkedArt, { recursive: true });
    await writeArtworkStateAtomic(unmarkedArt, makeState(null));
    await expect(assertStoreKind(unmarkedArt, "artwork", { create: true })).rejects.toBeInstanceOf(StoreKindMismatchError);
    expect(existsSync(join(unmarkedArt, STORE_KIND_FILE))).toBe(false);

    // Blocking #6: Legacy empty story store (only empty generations/ + staging/) upgrades cleanly!
    const legacyEmpty = join(root, "legacy-empty-story");
    mkdirSync(join(legacyEmpty, "generations"), { recursive: true });
    mkdirSync(join(legacyEmpty, "staging"), { recursive: true });
    await assertStoreKind(legacyEmpty, "story", { create: true, allowLegacyStory: true });
    expect(readFileSync(join(legacyEmpty, STORE_KIND_FILE), "utf8").trim()).toBe("story");

    // Unmarked dir with unexpected file inside generations/ or extra dir foo/ is still rejected!
    const badLegacy1 = join(root, "bad-legacy-1");
    mkdirSync(join(badLegacy1, "generations"), { recursive: true });
    writeFileSync(join(badLegacy1, "generations", "notes.txt"), "not-story");
    await expect(assertStoreKind(badLegacy1, "story", { create: true, allowLegacyStory: true })).rejects.toBeInstanceOf(StoreKindMismatchError);

    const badLegacy2 = join(root, "bad-legacy-2");
    mkdirSync(join(badLegacy2, "generations"), { recursive: true });
    mkdirSync(join(badLegacy2, "foo"), { recursive: true });
    await expect(assertStoreKind(badLegacy2, "story", { create: true, allowLegacyStory: true })).rejects.toBeInstanceOf(StoreKindMismatchError);

    // Concurrent exclusive creation (flag: "wx") never overwrites ownership.
    const raceDir = join(root, "race-kind");
    mkdirSync(raceDir, { recursive: true });
    const [r1, r2] = await Promise.allSettled([
      assertStoreKind(raceDir, "artwork", { create: true }),
      assertStoreKind(raceDir, "story", { create: true }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual(["fulfilled", "rejected"]);

    // Identical, nested, and symlinked paths are rejected.
    await expect(assertDistinctStorePaths(storyHome, storyHome)).rejects.toBeInstanceOf(StoreKindMismatchError);
    await expect(assertDistinctStorePaths(storyHome, join(storyHome, "nested", "art"))).rejects.toBeInstanceOf(StoreKindMismatchError);
    mkdirSync(storyHome, { recursive: true });
    const linkToStory = join(root, "art-link");
    symlinkSync(storyHome, linkToStory, "dir");
    await expect(assertDistinctStorePaths(storyHome, linkToStory)).rejects.toBeInstanceOf(StoreKindMismatchError);

    // Populated legacy story store (generations/*/endfield.sqlite.manifest.json) is accepted by story & rejected by artwork.
    const legacy = join(root, "legacy-story");
    mkdirSync(join(legacy, "generations", "snap1"), { recursive: true });
    writeFileSync(join(legacy, "current"), `${"a".repeat(64)}\n`);
    writeFileSync(join(legacy, "generations", "snap1", "endfield.sqlite.manifest.json"), "{}");
    await expect(assertStoreKind(legacy, "artwork", { create: true })).rejects.toBeInstanceOf(StoreKindMismatchError);
    await ensureLayout(storePaths(legacy));
    expect(readFileSync(join(legacy, STORE_KIND_FILE), "utf8").trim()).toBe("story");

    // Story CLI rejects destructive commands when EF_STORY_HOME collides with EF_ARTWORK_HOME.
    const saved = { story: process.env.EF_STORY_HOME, art: process.env.EF_ARTWORK_HOME, mode: process.env.EF_ARTWORK_MODE };
    const errs: string[] = [];
    try {
      process.env.EF_STORY_HOME = artworkHome;
      process.env.EF_ARTWORK_HOME = artworkHome;
      process.env.EF_ARTWORK_MODE = "invalid-mode";
      const code = await runStoryCommand(["import", join(root, "pkg")], { stdout: () => undefined, stderr: (t) => void errs.push(t) });
      expect(code).toBe(1);
      expect(errs.join("\n")).toMatch(/EF_STORY_HOME.*EF_ARTWORK_HOME/);
    } finally {
      if (saved.story === undefined) delete process.env.EF_STORY_HOME; else process.env.EF_STORY_HOME = saved.story;
      if (saved.art === undefined) delete process.env.EF_ARTWORK_HOME; else process.env.EF_ARTWORK_HOME = saved.art;
      if (saved.mode === undefined) delete process.env.EF_ARTWORK_MODE; else process.env.EF_ARTWORK_MODE = saved.mode;
    }
  });

  test.skipIf(process.platform === "win32")(
    "ensureLayout tolerates read-only create on legacy story store, but NEVER suppresses EACCES on reading .store-kind",
    async () => {
      const root = makeSandbox();
      const roLegacy = join(root, "ro-story");
      mkdirSync(join(roLegacy, "generations", "snap1"), { recursive: true });
      writeFileSync(join(roLegacy, "generations", "snap1", "endfield.sqlite.manifest.json"), "{}");
      chmodSync(roLegacy, 0o500);
      try { await expect(ensureLayout(storePaths(roLegacy))).resolves.toBeUndefined(); } finally { chmodSync(roLegacy, 0o700); }

      const unreadableKind = join(root, "unreadable-kind");
      mkdirSync(unreadableKind, { recursive: true });
      const kindPath = join(unreadableKind, STORE_KIND_FILE);
      writeFileSync(kindPath, "artwork\n");
      chmodSync(kindPath, 0o000);
      try { await expect(ensureLayout(storePaths(unreadableKind))).rejects.toMatchObject({ code: "EACCES" }); } finally { chmodSync(kindPath, 0o600); }

      const roArt = join(root, "ro-art");
      mkdirSync(roArt, { recursive: true });
      writeFileSync(join(roArt, STORE_KIND_FILE), "artwork\n");
      chmodSync(roArt, 0o500);
      try { await expect(ensureLayout(storePaths(roArt))).rejects.toBeInstanceOf(StoreKindMismatchError); } finally { chmodSync(roArt, 0o700); }
    },
  );

  test("rejects symlinked storage subdirectories in artwork layout/CAS/prune AND reading layout/prune (B6)", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    const outside = join(root, "outside");
    mkdirSync(home, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "precious.txt"), "keep");
    writeFileSync(join(home, STORE_KIND_FILE), "artwork\n");
    symlinkSync(outside, join(home, "objects"), "dir");
    await expect(ensureArtworkStoreLayout(home)).rejects.toBeInstanceOf(StoreKindMismatchError);
    await expect(pruneArtworkStore(home)).rejects.toBeInstanceOf(StoreKindMismatchError);
    await expect(assertSafeCasObjectPath(home, "a".repeat(64), "image/png")).rejects.toBeInstanceOf(StoreKindMismatchError);

    // B6: Symlinked generations/ or staging/ in story store MUST be rejected before clearing/pruning!
    const storySym = join(root, "story-sym");
    mkdirSync(storySym, { recursive: true });
    writeFileSync(join(storySym, STORE_KIND_FILE), "story\n");
    symlinkSync(outside, join(storySym, "staging"), "dir");
    await expect(ensureLayout(storePaths(storySym))).rejects.toBeInstanceOf(StoreKindMismatchError);
    await expect(pruneGenerations(storySym)).rejects.toBeInstanceOf(StoreKindMismatchError);
    expect(existsSync(join(outside, "precious.txt"))).toBe(true);

    // Symlinked generation entry inside story generations/ MUST also be rejected before prune!
    const storySymEntry = join(root, "story-sym-entry");
    await ensureLayout(storePaths(storySymEntry));
    symlinkSync(outside, join(storySymEntry, "generations", "a".repeat(64)), "dir");
    await expect(pruneGenerations(storySymEntry)).rejects.toBeInstanceOf(StoreKindMismatchError);
    expect(existsSync(join(outside, "precious.txt"))).toBe(true);
  });
});

describe("metadata-aware pins, effective gen, staged CAS, disk need & lease-protected export", () => {
  test("supports hex-named dirs, metadata pin resolution, effective gen precedence, CAS staging, and 128 MiB disk need", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    await ensureArtworkStoreLayout(home);

    const g1a = await installFixtureGen(home, "g1", ["large"], { immutable: true, syncedAt: 1000 });
    const g1b = await installFixtureGen(home, "g1", ["large", "original"], { immutable: true, syncedAt: 2000 });
    const g2HexName = parseArtworkManifest(
      JSON.parse(readFileSync(join(FIXTURE_ROOT, "g2", ARTWORK_FILES.manifest), "utf8")),
    ).generation.slice(0, 16);
    const g2Hex = await installFixtureGen(home, "g2", ["large", "original"], { dirName: g2HexName, syncedAt: 1500 });

    expect(isValidGenerationDirName(g1a.dirName)).toBe(true);
    expect(isValidGenerationDirName(g2Hex.dirName)).toBe(true);
    expect(await loadInstalledGeneration(home, g2Hex.dirName)).not.toBeNull();

    // Metadata-aware pin matching: tag, dirName, hex prefix (including hex-named dir!)
    expect((await resolvePinnedGenerationDirNames(home, g1a.tag)).sort()).toEqual([g1a.dirName, g1b.dirName].sort());
    expect(await resolvePinnedGenerationDirNames(home, g2Hex.tag)).toEqual([g2Hex.dirName]);
    expect(await resolvePinnedGenerationDirNames(home, g2Hex.manifest.generation.slice(0, 8))).toEqual([g2Hex.dirName]);
    expect(await resolvePinnedGenerationDirNames(home, g1a.dirName)).toEqual([g1a.dirName]);

    // Effective generation precedence: state.current > state.previous > newest syncedAt > null
    const state = makeState(g2Hex.dirName, g1a.dirName);
    expect(await resolveEffectiveGenerationDirName(home, state, null)).toBe(g2Hex.dirName);
    expect(await resolveEffectiveGenerationDirName(home, state, g1a.tag)).toBe(g1a.dirName); // prefers state.previous
    expect(await resolveEffectiveGenerationDirName(home, makeState(g2Hex.dirName), g1a.tag)).toBe(g1b.dirName); // newest syncedAt
    expect(await resolveEffectiveGenerationDirName(home, state, "artwork-9.9.9-r1")).toBeNull();

    // measureArtworkDiskUsage includes envPin in protected dirs.
    await writeArtworkStateAtomic(home, makeState(g2Hex.dirName));
    const usageNoPin = await measureArtworkDiskUsage(home);
    const usageWithPin = await measureArtworkDiskUsage(home, { envPin: g1b.tag });
    expect(usageWithPin.rollbackAndLeaseBytes).toBeGreaterThanOrEqual(usageNoPin.rollbackAndLeaseBytes);
    expect(usageWithPin.evictableCacheBytes).toBeLessThanOrEqual(usageNoPin.evictableCacheBytes);

    // Stage CAS object outside .lock and commit inside .lock.
    const stagedDir = join(await createTxDir(home), "staged");
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xca, 0xfe]);
    const pngSha = sha256Hex(pngBytes);
    await stageCasObject(stagedDir, pngSha, "image/png", pngBytes);
    expect(await commitStagedObjectsToCas(home, stagedDir)).toEqual({ committed: 1, reused: 0 });
    await stageCasObject(stagedDir, pngSha, "image/png", pngBytes);
    expect(await commitStagedObjectsToCas(home, stagedDir)).toEqual({ committed: 0, reused: 1 });

    // Tx-intent protects orphan CAS object while tx process is live (fsync'd).
    const liveTx = await createTxDir(home);
    const key = objectRelativeKey(pngSha, "image/png");
    await writeTxIntent(liveTx, { objects: [key] });
    expect((await pruneArtworkStore(home)).aborted).toBe(false);
    expect(existsSync(objectPathFor(home, pngSha, "image/png"))).toBe(true);

    // Corrupt tx-intent aborts prune fail-closed; dead-PID tx-intent lets prune remove orphan.
    writeFileSync(join(liveTx, TX_INTENT_FILE), "{corrupt");
    expect((await pruneArtworkStore(home)).aborted).toBe(true);
    const deadChild = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await deadChild.exited;
    await writeTxIntent(liveTx, { pid: deadChild.pid, startTime: null, objects: [key] });
    expect((await pruneArtworkStore(home)).aborted).toBe(false);
    expect(existsSync(objectPathFor(home, pngSha, "image/png"))).toBe(false);

    // estimateSyncDiskNeed sums ALL objectsToStage (even if same-length file exists on disk!) + peak part + 128 MiB headroom.
    const fakeObjPath = objectPathFor(home, pngSha, "image/png");
    mkdirSync(join(home, "objects", pngSha.slice(0, 2)), { recursive: true });
    writeFileSync(fakeObjPath, Buffer.alloc(1000, 0x41));
    const need = await estimateSyncDiskNeed(home, [{ sha256: pngSha, mime: "image/png", bytes: 1000 }], [5000, 9000]);
    expect(need).toBe(1000 + 9000 + ARTWORK_DISK_HEADROOM_BYTES);
    await expect(checkArtworkDiskSpace(home, need, { freeBytes: async () => need - 1 })).rejects.toThrow(/磁盘空间不足/);
    await expect(checkArtworkDiskSpace(home, need, { freeBytes: async () => need + 1024 })).resolves.toMatchObject({ neededBytes: need });

    // Empty synced.entries MUST be rejected.
    const loadedG2 = (await loadInstalledGeneration(home, g2Hex.dirName))!;
    await expect(verifyRequiredCasObjects(home, { index: loadedG2.index, synced: { ...loadedG2.synced, entries: [] } })).rejects.toThrow(/不能为空/);
    writeFileSync(join(home, "generations", g2Hex.dirName, "synced.json"), JSON.stringify({ ...loadedG2.synced, entries: [] }));
    await expect(readSyncedManifest(join(home, "generations", g2Hex.dirName))).rejects.toThrow(/非空/);
    await expect(verifyArtworkStore(home, { deep: true })).rejects.toThrow();
  });

  test("exportArtworkFromStore acquires & releases lease, checks synced scope & symlinks, and rollback deep-verifies", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    await ensureArtworkStoreLayout(home);

    const g1 = await installFixtureGen(home, "g1", ["large"]); // original NOT synced
    const g2 = await installFixtureGen(home, "g2", ["large", "original"]);
    await writeArtworkStateAtomic(home, makeState(g2.dirName, g1.dirName));

    const g2Loaded = (await loadInstalledGeneration(home, g2.dirName))!;
    const outFile = join(root, "exports", "out.png");
    const exported = await exportArtworkFromStore(home, g2Loaded.index.artworks[0]!.id, "original", outFile, {
      storyHome: join(root, "reading"),
    });
    expect(sha256Hex(readFileSync(outFile))).toBe(exported.sha256);
    expect(exported.generation).toBe(g2.manifest.generation);
    expect(exported.tag).toBe(g2.tag);
    // Lease must be released after export completes.
    expect((await scanLiveArtworkLeases(home, { pruneStale: false })).active).toHaveLength(0);

    // Unsynced variant on pinned g1 is refused (and lease released in finally).
    const g1Loaded = (await loadInstalledGeneration(home, g1.dirName))!;
    await expect(
      exportArtworkFromStore(home, g1Loaded.index.artworks[0]!.id, "original", join(root, "exports", "nope.png"), {
        envPin: g1.tag,
      }),
    ).rejects.toThrow(/已同步清单/);
    expect((await scanLiveArtworkLeases(home, { pruneStale: false })).active).toHaveLength(0);

    // Export into artworkHome is refused.
    await expect(
      exportArtworkFromStore(home, g2Loaded.index.artworks[0]!.id, "original", join(home, "escape.png")),
    ).rejects.toThrow(/导出路径/);

    // Rollback deep SHA-256 verification rejects tampered previous objects.
    const g1OnlyArt = g1Loaded.index.artworks.find((a) => a.id === "art:character:potential:chr_0000_fixture:pic_3")!;
    const sample = g1OnlyArt.variants.large;
    const objPath = objectPathFor(home, sample.sha256, sample.mime);
    const orig = readFileSync(objPath);
    const tampered = Buffer.from(orig);
    tampered[tampered.length - 1] ^= 0xff;
    writeFileSync(objPath, tampered);
    await expect(rollbackArtworkStore(home)).rejects.toThrow(/SHA-256|魔数/);
    expect((await readArtworkState(home))?.current).toBe(g2.dirName);

    writeFileSync(objPath, orig);
    await expect(rollbackArtworkStore(home, { storyHome: home })).rejects.toBeInstanceOf(StoreKindMismatchError);
    const rolled = await rollbackArtworkStore(home, { storyHome: join(root, "reading") });
    expect(rolled.current).toBe(g1.dirName);
    expect(rolled.previous).toBe(g2.dirName);
  });
});

describe("release client transient retries, stream recovery & token isolation (S4/S14)", () => {
  test("retries transient 429/503/network errors, recovers interrupted downloadAsset streams, and never retries fatal errors", async () => {
    const root = makeSandbox("ef-release-");

    let apiCalls = 0;
    const apiHeaders: Array<Record<string, string>> = [];
    const apiFetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      apiCalls++;
      apiHeaders.push((init?.headers as Record<string, string>) ?? {});
      if (apiCalls === 1) return new Response("rate", { status: 429, headers: { "retry-after": "0" } });
      if (apiCalls === 2) throw new Error("ECONNRESET");
      return new Response(JSON.stringify([{ tag_name: "artwork-1-r1", draft: false, prerelease: false, assets: [] }]), { status: 200 });
    }) as unknown as typeof fetch;
    const list = await listReleases("o/r", { token: "gh-secret", fetcher: apiFetcher, apiBase: "https://api.example", retryBaseDelayMs: 5, maxRetryDelayMs: 50 });
    expect(list).toHaveLength(1);
    expect(apiCalls).toBe(3);
    expect(apiHeaders.every((h) => h.authorization === "Bearer gh-secret")).toBe(true);

    let forbiddenCalls = 0;
    const forbiddenFetcher = (async () => { forbiddenCalls++; return new Response("forbidden", { status: 403 }); }) as unknown as typeof fetch;
    await expect(listReleases("o/r", { fetcher: forbiddenFetcher, apiBase: "https://api.example", retryBaseDelayMs: 5 })).rejects.toThrow("HTTP 403");
    expect(forbiddenCalls).toBe(1);

    let assetCalls = 0;
    const assetFetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      assetCalls++;
      expect((init?.headers as Record<string, string> | undefined)?.authorization).toBeUndefined();
      return assetCalls === 1 ? new Response("unavailable", { status: 503 }) : new Response("ok-bytes", { status: 200 });
    }) as unknown as typeof fetch;
    const buf = await readAsset({ name: "a", size: 8, url: "https://cdn.example/a" }, { fetcher: assetFetcher, maxBytes: 100, retryBaseDelayMs: 5, maxRetryDelayMs: 50 });
    expect(buf.toString()).toBe("ok-bytes");
    expect(assetCalls).toBe(2);

    // S4: downloadAsset retries interrupted response body stream, removes partial file between attempts, and succeeds!
    let streamCalls = 0;
    const interruptedFetcher = (async () => {
      streamCalls++;
      if (streamCalls === 1) {
        const brokenStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial-"));
            controller.error(new Error("ECONNRESET mid-stream"));
          },
        });
        return new Response(brokenStream, { status: 200 });
      }
      return new Response("complete-payload", { status: 200 });
    }) as unknown as typeof fetch;
    const destOk = join(root, "downloaded.bin");
    const written = await downloadAsset(
      { name: "part.zip", size: 16, url: "https://cdn.example/part.zip" },
      destOk,
      { fetcher: interruptedFetcher, maxBytes: 1024, maxRetries: 2, retryBaseDelayMs: 5, maxRetryDelayMs: 20 },
    );
    expect(written).toBe(16);
    expect(streamCalls).toBe(2);
    expect(readFileSync(destOk, "utf8")).toBe("complete-payload");

    // S4: downloadAsset does NOT retry size-cap overflow or HTTP 404, and cleans up partial file!
    let capCalls = 0;
    const oversizeFetcher = (async () => {
      capCalls++;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;
    const destCap = join(root, "oversize.bin");
    await expect(
      downloadAsset({ name: "big.zip", size: 64, url: "https://cdn.example/big.zip" }, destCap, {
        fetcher: oversizeFetcher, maxBytes: 16, maxRetries: 2, retryBaseDelayMs: 5,
      }),
    ).rejects.toThrow(/超过大小上限/);
    expect(capCalls).toBe(1);
    expect(existsSync(destCap)).toBe(false);

    let notFoundCalls = 0;
    const notFoundFetcher = (async () => { notFoundCalls++; return new Response("missing", { status: 404 }); }) as unknown as typeof fetch;
    await expect(
      downloadAsset({ name: "missing.zip", size: 10, url: "https://cdn.example/missing.zip" }, join(root, "missing.bin"), {
        fetcher: notFoundFetcher, maxBytes: 100, maxRetries: 2, retryBaseDelayMs: 5,
      }),
    ).rejects.toThrow("HTTP 404");
    expect(notFoundCalls).toBe(1);

    const ctrl = new AbortController();
    const slowRetryFetcher = (async () => { setTimeout(() => ctrl.abort(), 20); return new Response("slow", { status: 429, headers: { "retry-after": "60" } }); }) as unknown as typeof fetch;
    const start = Date.now();
    await expect(listReleases("o/r", { fetcher: slowRetryFetcher, apiBase: "https://api.example", signal: ctrl.signal, maxRetryDelayMs: 5_000 })).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});
