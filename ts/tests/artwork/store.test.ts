import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { listReleases, readAsset } from "../../src/api/readingRelease.js";
import {
  ARTWORK_FILES, ARTWORK_SCHEMA, ARTWORK_VARIANTS, artworkTag,
  parseArtworkCoverage, parseArtworkIndex, parseArtworkManifest, sha256Hex, sliceVerifiedMember,
  type ArtworkManifest, type ArtworkVariantName,
} from "../../src/artwork/contract.js";
import { acquireArtworkLease, scanLiveArtworkLeases } from "../../src/artwork/leases.js";
import {
  ArtworkLockBusyError, inspectStaleArtworkLock, reclaimStaleArtworkLock, withArtworkLock,
} from "../../src/artwork/lock.js";
import { pruneArtworkStore } from "../../src/artwork/prune.js";
import {
  TX_INTENT_FILE, checkArtworkDiskSpace, commitStagedObjectsToCas, createImmutableGenerationDirName,
  createTxDir, ensureArtworkStoreLayout, estimateSyncDiskNeed, exportArtworkFromStore, generationDirName,
  isValidGenerationDirName, loadInstalledGeneration, measureArtworkDiskUsage, objectPathFor,
  objectRelativeKey, readArtworkState, readSyncedManifest, resolvePinnedDirNames, rollbackArtworkStore,
  stageCasObject, verifyArtworkStore, verifyRequiredCasObjects, writeArtworkStateAtomic, writeCasObject,
  writeTxIntent, type ArtworkStoreState, type ArtworkSyncedFile,
} from "../../src/artwork/store.js";
import { runStoryCommand } from "../../src/reading/cli.js";
import { ensureLayout, storePaths } from "../../src/reading/layout.js";
import { processNamespaceContext } from "../../src/store/process.js";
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
  home: string, name: "g1" | "g2" | "g3",
  variants: readonly ArtworkVariantName[] = ARTWORK_VARIANTS, opts: { immutable?: boolean } = {},
): Promise<{ dirName: string; tag: string; manifest: ArtworkManifest }> {
  const srcDir = join(FIXTURE_ROOT, name);
  const manifestRaw = readFileSync(join(srcDir, ARTWORK_FILES.manifest));
  const indexRaw = gunzipSync(readFileSync(join(srcDir, ARTWORK_FILES.indexGzip)));
  const coverageRaw = readFileSync(join(srcDir, ARTWORK_FILES.coverage));
  const manifest = parseArtworkManifest(JSON.parse(manifestRaw.toString("utf8")));
  const index = parseArtworkIndex(JSON.parse(indexRaw.toString("utf8")));
  parseArtworkCoverage(JSON.parse(coverageRaw.toString("utf8")));

  const tag = artworkTag(manifest.versions.res, manifest.revision);
  const dirName = opts.immutable ? createImmutableGenerationDirName(tag, manifest.generation) : generationDirName(tag, manifest.generation);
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
  const synced: ArtworkSyncedFile = {
    schema: ARTWORK_SCHEMA, generation: manifest.generation, tag,
    entries: [...scopeStats.values()].map((s) => ({
      group: s.group, variant: s.variant, syncedAt: Date.now(), source: "import", objectCount: s.count, totalBytes: s.bytes,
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

describe("storeKind, path isolation & symlink guards (MCP-B1/B6/S16)", () => {
  test("rejects mismatch, unmarked non-empty dirs, nested/symlinked roots, and story CLI path collision", async () => {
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

    // Positively identified unmarked artwork store (valid state.json) IS accepted.
    const unmarkedArt = join(root, "unmarked-art");
    mkdirSync(unmarkedArt, { recursive: true });
    await writeArtworkStateAtomic(unmarkedArt, makeState(null));
    await assertStoreKind(unmarkedArt, "artwork", { create: true });
    expect(readFileSync(join(unmarkedArt, STORE_KIND_FILE), "utf8").trim()).toBe("artwork");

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

    // Legacy story store (generations/*/endfield.sqlite.manifest.json) is accepted by story & rejected by artwork.
    const legacy = join(root, "legacy-story");
    mkdirSync(join(legacy, "generations", "snap1"), { recursive: true });
    writeFileSync(join(legacy, "current"), `${"a".repeat(64)}\n`);
    writeFileSync(join(legacy, "generations", "snap1", "endfield.sqlite.manifest.json"), "{}");
    await expect(assertStoreKind(legacy, "artwork", { create: true })).rejects.toBeInstanceOf(StoreKindMismatchError);
    await ensureLayout(storePaths(legacy));
    expect(readFileSync(join(legacy, STORE_KIND_FILE), "utf8").trim()).toBe("story");

    // Story CLI rejects destructive commands when EF_STORY_HOME collides with EF_ARTWORK_HOME (even if unrelated artwork env is invalid).
    const saved = {
      story: process.env.EF_STORY_HOME, art: process.env.EF_ARTWORK_HOME, mode: process.env.EF_ARTWORK_MODE,
    };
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

      // Unreadable existing .store-kind (0o000) MUST propagate EACCES!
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

  test("rejects symlinked storage subdirectories in layout and prune", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    const outside = join(root, "outside");
    mkdirSync(home, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(home, STORE_KIND_FILE), "artwork\n");
    symlinkSync(outside, join(home, "objects"), "dir");
    await expect(ensureArtworkStoreLayout(home)).rejects.toBeInstanceOf(StoreKindMismatchError);
    await expect(pruneArtworkStore(home)).rejects.toBeInstanceOf(StoreKindMismatchError);
  });
});

describe("immutable generations, staged CAS, tx-intent & disk space (MCP-B3/B4/S12)", () => {
  test("supports immutable generation dirs, CAS staging/commit, tx-intent GC protection, and disk-space checks", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    await ensureArtworkStoreLayout(home);

    const g1a = await installFixtureGen(home, "g1", ["large"], { immutable: true });
    const g1b = await installFixtureGen(home, "g1", ["large", "original"], { immutable: true });
    expect(g1a.dirName).not.toBe(g1b.dirName);
    expect(isValidGenerationDirName(g1a.dirName)).toBe(true);
    expect(await loadInstalledGeneration(home, g1a.dirName)).not.toBeNull();
    expect(await loadInstalledGeneration(home, g1b.dirName)).not.toBeNull();
    expect((await resolvePinnedDirNames(home, g1a.tag)).sort()).toEqual([g1a.dirName, g1b.dirName].sort());

    // Stage CAS object outside .lock and commit inside .lock.
    const stagedDir = join(await createTxDir(home), "staged");
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xca, 0xfe]);
    const pngSha = sha256Hex(pngBytes);
    await stageCasObject(stagedDir, pngSha, "image/png", pngBytes);
    expect(await commitStagedObjectsToCas(home, stagedDir)).toEqual({ committed: 1, reused: 0 });
    await stageCasObject(stagedDir, pngSha, "image/png", pngBytes);
    expect(await commitStagedObjectsToCas(home, stagedDir)).toEqual({ committed: 0, reused: 1 });

    // Tx-intent protects orphan CAS object while tx process is live.
    await writeArtworkStateAtomic(home, makeState(g1b.dirName));
    const liveTx = await createTxDir(home);
    const key = objectRelativeKey(pngSha, "image/png");
    await writeTxIntent(liveTx, { objects: [key] });
    const prunedWithTx = await pruneArtworkStore(home);
    expect(prunedWithTx.aborted).toBe(false);
    expect(existsSync(objectPathFor(home, pngSha, "image/png"))).toBe(true);

    // Corrupt tx-intent aborts prune fail-closed.
    writeFileSync(join(liveTx, TX_INTENT_FILE), "{corrupt");
    expect((await pruneArtworkStore(home)).aborted).toBe(true);

    // Dead-PID tx-intent does NOT protect the orphan object.
    const deadChild = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await deadChild.exited;
    await writeTxIntent(liveTx, { pid: deadChild.pid, startTime: null, objects: [key] });
    const prunedAfterDeadTx = await pruneArtworkStore(home);
    expect(prunedAfterDeadTx.aborted).toBe(false);
    expect(existsSync(objectPathFor(home, pngSha, "image/png"))).toBe(false);

    // Empty synced.entries MUST be rejected by readSyncedManifest and verifyRequiredCasObjects.
    const loadedB = (await loadInstalledGeneration(home, g1b.dirName))!;
    await expect(verifyRequiredCasObjects(home, { index: loadedB.index, synced: { ...loadedB.synced, entries: [] } })).rejects.toThrow(/不能为空/);
    writeFileSync(join(home, "generations", g1b.dirName, "synced.json"), JSON.stringify({ ...loadedB.synced, entries: [] }));
    await expect(readSyncedManifest(join(home, "generations", g1b.dirName))).rejects.toThrow(/非空/);
    await expect(verifyArtworkStore(home, { deep: true })).rejects.toThrow();

    // Disk-space estimate & checkArtworkDiskSpace.
    const need = await estimateSyncDiskNeed(home, [{ sha256: pngSha, mime: "image/png", bytes: 1000 }], [5000, 9000]);
    expect(need).toBe(1000 + 9000 + 64 * 2 ** 20);
    await expect(checkArtworkDiskSpace(home, need, { freeBytes: async () => need - 1 })).rejects.toThrow(/磁盘空间不足/);
    await expect(checkArtworkDiskSpace(home, need, { freeBytes: async () => need + 1024 })).resolves.toMatchObject({ neededBytes: need });
  });
});

describe("fenced stale-lock takeover & concurrency (MCP-B5)", () => {
  test("never clobbers live successor on dead-owner or ownerless TOCTOU race, and serializes concurrent contenders", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    await ensureArtworkStoreLayout(home);

    const ns = processNamespaceContext();
    const lockDir = join(home, ".lock");
    const deadChild = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await deadChild.exited;

    // 1) Deterministic dead-owner TOCTOU race: B inspects dead A, live C replaces .lock, delayed B calls reclaim -> restores C!
    mkdirSync(lockDir);
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: deadChild.pid, startTime: null, bootId: ns?.bootId ?? null, pidNs: ns?.pidNs ?? null, token: "dead-A", createdAt: Date.now() }),
    );
    const planDead = inspectStaleArtworkLock(lockDir);
    expect(planDead?.kind).toBe("dead-owner");

    // Live successor C takes over before delayed B runs reclaim.
    rmTemp(lockDir);
    mkdirSync(lockDir);
    const liveCRaw = JSON.stringify({ pid: process.pid, startTime: null, bootId: ns?.bootId ?? null, pidNs: ns?.pidNs ?? null, token: "live-C", createdAt: Date.now() });
    writeFileSync(join(lockDir, "owner.json"), liveCRaw);

    expect(reclaimStaleArtworkLock(lockDir, planDead!)).toBe(false);
    expect(readFileSync(join(lockDir, "owner.json"), "utf8")).toBe(liveCRaw);
    expect(readdirSync(home).filter((n) => n.startsWith(".lock.reclaim-"))).toEqual([]);

    // Active PID still blocks even when old.
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(lockDir, twoHoursAgo, twoHoursAgo);
    await expect(withArtworkLock(home, async () => "nope", { waitMs: 120 })).rejects.toBeInstanceOf(ArtworkLockBusyError);

    // 2) Deterministic ownerless TOCTOU race: B inspects old ownerless lock, live C replaces .lock -> delayed B restores C!
    rmTemp(lockDir);
    mkdirSync(lockDir);
    const pastGrace = new Date(Date.now() - 15_000);
    utimesSync(lockDir, pastGrace, pastGrace);
    const planOwnerless = inspectStaleArtworkLock(lockDir);
    expect(planOwnerless?.kind).toBe("ownerless");

    rmTemp(lockDir);
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "owner.json"), liveCRaw);
    expect(reclaimStaleArtworkLock(lockDir, planOwnerless!)).toBe(false);
    expect(readFileSync(join(lockDir, "owner.json"), "utf8")).toBe(liveCRaw);

    // Cross-namespace dead PID still blocked.
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: deadChild.pid, startTime: "12345", bootId: "foreign-boot", pidNs: "pid:[999999999]", token: "foreign", createdAt: Date.now() - 60_000 }),
    );
    await expect(withArtworkLock(home, async () => "nope", { waitMs: 120 })).rejects.toBeInstanceOf(ArtworkLockBusyError);

    // 3) Concurrent contenders racing against dead-owner lock execute mutually exclusively.
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: deadChild.pid, startTime: null, bootId: ns?.bootId ?? null, pidNs: ns?.pidNs ?? null, token: "dead-race", createdAt: Date.now() }),
    );
    let active = 0;
    let maxOverlap = 0;
    const worker = () => withArtworkLock(home, async () => {
      active++; maxOverlap = Math.max(maxOverlap, active); await Bun.sleep(40); active--; return "ok";
    }, { waitMs: 2_000 });
    expect(await Promise.all([worker(), worker(), worker()])).toEqual(["ok", "ok", "ok"]);
    expect(maxOverlap).toBe(1);
    expect(existsSync(lockDir)).toBe(false);
  });
});

describe("leases, safe prune, rollback deep verify & dry-run zero-mutation (MCP-B2/S2/S7)", () => {
  test("fail-closed prune on missing state/corrupt lease, envPin protection, skips unrelated files, and non-mutating dry-run", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");

    // Nonexistent dir -> clean no-op without creating dir.
    const noop = await pruneArtworkStore(home);
    expect(noop).toMatchObject({ aborted: false, removedGenerations: [], removedObjects: 0 });
    expect(existsSync(home)).toBe(false);

    // Unmarked existing dir -> rejected.
    mkdirSync(home, { recursive: true });
    await expect(pruneArtworkStore(home)).rejects.toBeInstanceOf(StoreKindMismatchError);

    rmTemp(home);
    await ensureArtworkStoreLayout(home);

    const g1 = await installFixtureGen(home, "g1");
    const g2 = await installFixtureGen(home, "g2");
    const g3 = await installFixtureGen(home, "g3");

    // Missing state.json while generations/ or objects/ non-empty MUST abort fail-closed!
    const missingState = await pruneArtworkStore(home);
    expect(missingState.aborted).toBe(true);
    expect(missingState.abortReason).toMatch(/state\.json 缺失/);
    expect(existsSync(join(home, "generations", g1.dirName))).toBe(true);

    await writeArtworkStateAtomic(home, makeState(g3.dirName, g2.dirName));
    const lease1 = await acquireArtworkLease(home, g1.dirName);

    // Inject unrelated files in generations/, objects/, and quarantine/ -> prune MUST ignore them!
    writeFileSync(join(home, "generations", "user-notes.txt"), "keep");
    writeFileSync(join(home, "objects", "not-a-shard.txt"), "keep");
    writeFileSync(join(home, "quarantine", "manual-note.txt"), "keep");

    // Inject a dead lease file to verify dry-run does NOT delete it (MCP-S7).
    const deadChild = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await deadChild.exited;
    const ns = processNamespaceContext();
    const deadLeasePath = join(home, "leases", "dead-lease.json");
    writeFileSync(deadLeasePath, JSON.stringify({
      id: "dead-lease", generationDir: g1.dirName, pid: deadChild.pid, startTime: null,
      bootId: ns?.bootId ?? null, pidNs: ns?.pidNs ?? null, createdAt: Date.now(),
    }));

    expect((await scanLiveArtworkLeases(home, { pruneStale: false })).active).toHaveLength(1);
    expect(existsSync(deadLeasePath)).toBe(true);

    // Dry-run performs ZERO mutations (even leaves dead lease intact and creates no .lock).
    await lease1.release();
    const dryWithEnvPin = await pruneArtworkStore(home, { dryRun: true, envPin: g1.tag });
    expect(dryWithEnvPin.aborted).toBe(false);
    expect(dryWithEnvPin.removedGenerations).toEqual([]);
    expect(existsSync(deadLeasePath)).toBe(true);
    expect(existsSync(join(home, ".lock"))).toBe(false);

    // Without envPin, dry-run previews removing g1 while still preserving dead lease.
    const preview = await pruneArtworkStore(home, { dryRun: true });
    expect(preview.removedGenerations).toEqual([g1.dirName]);
    expect(existsSync(deadLeasePath)).toBe(true);

    // Real prune reclaims g1, cleans dead lease, and leaves unrelated files untouched!
    const cleaned = await pruneArtworkStore(home, { storyHome: join(root, "reading") });
    expect(cleaned.aborted).toBe(false);
    expect(cleaned.removedGenerations).toEqual([g1.dirName]);
    expect(existsSync(deadLeasePath)).toBe(false);
    expect(existsSync(join(home, "generations", "user-notes.txt"))).toBe(true);
    expect(existsSync(join(home, "objects", "not-a-shard.txt"))).toBe(true);
    expect(existsSync(join(home, "quarantine", "manual-note.txt"))).toBe(true);

    // Overlapping storyHome rejected.
    await expect(pruneArtworkStore(home, { storyHome: home })).rejects.toBeInstanceOf(StoreKindMismatchError);
  });

  test("rollback performs deep SHA-256 verification and rejects tampered previous objects (MCP-S2)", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    await ensureArtworkStoreLayout(home);

    const g1 = await installFixtureGen(home, "g1");
    const g2 = await installFixtureGen(home, "g2");
    await writeArtworkStateAtomic(home, makeState(g2.dirName, g1.dirName));

    const g1Loaded = (await loadInstalledGeneration(home, g1.dirName))!;
    const g1OnlyArt = g1Loaded.index.artworks.find((a) => a.id === "art:character:potential:chr_0000_fixture:pic_3")!;
    const outFile = join(root, "exports", "out.png");
    const exported = await exportArtworkFromStore(home, g1Loaded.index.artworks[0]!.id, outFile, "original");
    expect(sha256Hex(readFileSync(outFile))).toBe(exported.sha256);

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
    expect((await measureArtworkDiskUsage(home)).totalObjectsBytes).toBeGreaterThan(0);
  });
});

describe("release client transient retries & token isolation (MCP-S4)", () => {
  test("retries transient 429/503/network errors with capped Retry-After, honors AbortSignal, and isolates token", async () => {
    let apiCalls = 0;
    const apiHeaders: Array<Record<string, string>> = [];
    const apiFetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      apiCalls++;
      apiHeaders.push((init?.headers as Record<string, string>) ?? {});
      if (apiCalls === 1) return new Response("rate", { status: 429, headers: { "retry-after": "0" } });
      if (apiCalls === 2) throw new Error("ECONNRESET");
      return new Response(JSON.stringify([{ tag_name: "artwork-1-r1", draft: false, prerelease: false, assets: [] }]), { status: 200 });
    }) as typeof fetch;
    const list = await listReleases("o/r", { token: "gh-secret", fetcher: apiFetcher, apiBase: "https://api.example", retryBaseDelayMs: 5, maxRetryDelayMs: 50 });
    expect(list).toHaveLength(1);
    expect(apiCalls).toBe(3);
    expect(apiHeaders.every((h) => h.authorization === "Bearer gh-secret")).toBe(true);

    let forbiddenCalls = 0;
    const forbiddenFetcher = (async () => { forbiddenCalls++; return new Response("forbidden", { status: 403 }); }) as typeof fetch;
    await expect(listReleases("o/r", { fetcher: forbiddenFetcher, apiBase: "https://api.example", retryBaseDelayMs: 5 })).rejects.toThrow("HTTP 403");
    expect(forbiddenCalls).toBe(1);

    let assetCalls = 0;
    const assetFetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      assetCalls++;
      expect((init?.headers as Record<string, string> | undefined)?.authorization).toBeUndefined();
      return assetCalls === 1 ? new Response("unavailable", { status: 503 }) : new Response("ok-bytes", { status: 200 });
    }) as typeof fetch;
    const buf = await readAsset({ name: "a", size: 8, url: "https://cdn.example/a" }, { fetcher: assetFetcher, maxBytes: 100, retryBaseDelayMs: 5, maxRetryDelayMs: 50 });
    expect(buf.toString()).toBe("ok-bytes");
    expect(assetCalls).toBe(2);

    const ctrl = new AbortController();
    const slowRetryFetcher = (async () => { setTimeout(() => ctrl.abort(), 20); return new Response("slow", { status: 429, headers: { "retry-after": "60" } }); }) as typeof fetch;
    const start = Date.now();
    await expect(listReleases("o/r", { fetcher: slowRetryFetcher, apiBase: "https://api.example", signal: ctrl.signal, maxRetryDelayMs: 5_000 })).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});
