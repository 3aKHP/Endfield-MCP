import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  ARTWORK_FILES, ARTWORK_SCHEMA, ARTWORK_VARIANTS, artworkTag,
  parseArtworkCoverage, parseArtworkIndex, parseArtworkManifest, sha256Hex, sliceVerifiedMember,
  type ArtworkManifest, type ArtworkVariantName,
} from "../../src/artwork/contract.js";
import { acquireArtworkLease, scanLiveArtworkLeases } from "../../src/artwork/leases.js";
import { ArtworkLockBusyError, withArtworkLock } from "../../src/artwork/lock.js";
import { pruneArtworkStore } from "../../src/artwork/prune.js";
import {
  createTxDir, ensureArtworkStoreLayout, exportArtworkFromStore, generationDirName,
  loadInstalledGeneration, measureArtworkDiskUsage, objectPathFor, readArtworkState,
  rollbackArtworkStore, verifyArtworkStore, writeArtworkStateAtomic, writeCasObject,
  type ArtworkStoreState, type ArtworkSyncedFile,
} from "../../src/artwork/store.js";
import {
  STORE_KIND_FILE, StoreKindMismatchError, assertDistinctStorePaths, assertStoreKind,
} from "../../src/artwork/storeKind.js";
import { ensureLayout, storePaths } from "../../src/reading/layout.js";
import { processNamespaceContext } from "../../src/utils/process.js";
import { rmTemp, tempDir } from "../reading/helpers.js";

const FIXTURE_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");
const FIXTURE_NAMES = ["g1", "g2", "g3"] as const;
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmTemp(d);
});

function makeSandbox(prefix = "ef-artwork-store-"): string {
  const d = tempDir(prefix);
  dirs.push(d);
  return d;
}

const FIXTURE_TAG_DIRS = (() => {
  const map = new Map<string, string>();
  for (const name of FIXTURE_NAMES) {
    const dir = join(FIXTURE_ROOT, name);
    const m = parseArtworkManifest(JSON.parse(readFileSync(join(dir, ARTWORK_FILES.manifest), "utf8")));
    map.set(artworkTag(m.versions.res, m.revision), dir);
  }
  return map;
})();

/** Install one frozen fixture generation (`g1`, `g2`, or `g3`) into `home` and write all CAS objects. */
async function installFixtureGen(
  home: string,
  name: "g1" | "g2" | "g3",
  variants: readonly ArtworkVariantName[] = ARTWORK_VARIANTS,
): Promise<{ dirName: string; tag: string; manifest: ArtworkManifest }> {
  const srcDir = join(FIXTURE_ROOT, name);
  const manifestRaw = readFileSync(join(srcDir, ARTWORK_FILES.manifest));
  const indexRaw = gunzipSync(readFileSync(join(srcDir, ARTWORK_FILES.indexGzip)));
  const coverageRaw = readFileSync(join(srcDir, ARTWORK_FILES.coverage));
  const manifest = parseArtworkManifest(JSON.parse(manifestRaw.toString("utf8")));
  const index = parseArtworkIndex(JSON.parse(indexRaw.toString("utf8")));
  parseArtworkCoverage(JSON.parse(coverageRaw.toString("utf8")));

  const tag = artworkTag(manifest.versions.res, manifest.revision);
  const dirName = generationDirName(tag, manifest.generation);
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
      const payload = sliceVerifiedMember(zipBytes, v.member, v.offset, v.bytes);
      await writeCasObject(home, v.sha256, v.mime, payload, txDir);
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
    schema: ARTWORK_SCHEMA,
    generation: manifest.generation,
    tag,
    entries: [...scopeStats.values()].map((s) => ({
      group: s.group,
      variant: s.variant,
      syncedAt: Date.now(),
      source: "import",
      objectCount: s.count,
      totalBytes: s.bytes,
    })),
  };
  writeFileSync(join(genDir, "synced.json"), JSON.stringify(synced, null, 2));
  return { dirName, tag, manifest };
}

function makeState(current: string | null, previous: string | null = null, pin: string | null = null): ArtworkStoreState {
  return {
    schema: ARTWORK_SCHEMA,
    current,
    previous,
    pin,
    subscriptions: { groups: ["character", "sns", "reading"], includeOriginal: true },
    updatedAt: Date.now(),
  };
}

describe("storeKind & path isolation", () => {
  test("rejects .store-kind mismatch, identical/nested/symlinked roots, and preserves legacy story compatibility", async () => {
    const root = makeSandbox();
    const storyHome = join(root, "reading");
    const artworkHome = join(root, "artwork");

    // Distinct sibling roots succeed.
    await assertDistinctStorePaths(storyHome, artworkHome);
    await ensureArtworkStoreLayout(artworkHome, storyHome);
    expect(readFileSync(join(artworkHome, STORE_KIND_FILE), "utf8").trim()).toBe("artwork");

    // Story layout refuses an artwork directory (NEVER swallows StoreKindMismatchError).
    await expect(ensureLayout(storePaths(artworkHome))).rejects.toBeInstanceOf(StoreKindMismatchError);
    await expect(assertStoreKind(artworkHome, "story", { allowLegacyStory: true })).rejects.toBeInstanceOf(
      StoreKindMismatchError,
    );

    // Identical or nested paths are rejected (even before directories exist).
    await expect(assertDistinctStorePaths(storyHome, storyHome)).rejects.toBeInstanceOf(StoreKindMismatchError);
    await expect(assertDistinctStorePaths(storyHome, join(storyHome, "nested", "art"))).rejects.toBeInstanceOf(
      StoreKindMismatchError,
    );
    await expect(assertDistinctStorePaths(join(artworkHome, "sub"), artworkHome)).rejects.toBeInstanceOf(
      StoreKindMismatchError,
    );

    // Symlink pointing into storyHome is detected via realpath.
    mkdirSync(storyHome, { recursive: true });
    const linkToStory = join(root, "art-link");
    symlinkSync(storyHome, linkToStory, "dir");
    await expect(assertDistinctStorePaths(storyHome, linkToStory)).rejects.toBeInstanceOf(StoreKindMismatchError);
    await expect(assertDistinctStorePaths(storyHome, join(linkToStory, "deep"))).rejects.toBeInstanceOf(
      StoreKindMismatchError,
    );

    // Legacy story store (no .store-kind, has generations/ + current) is accepted by story & rejected by artwork.
    const legacy = join(root, "legacy-story");
    mkdirSync(join(legacy, "generations", "snap1"), { recursive: true });
    writeFileSync(join(legacy, "current"), `${"a".repeat(64)}\n`);
    writeFileSync(join(legacy, "generations", "snap1", "endfield.sqlite.manifest.json"), "{}");
    await expect(assertStoreKind(legacy, "artwork", { create: true })).rejects.toBeInstanceOf(StoreKindMismatchError);
    await ensureLayout(storePaths(legacy));
    expect(readFileSync(join(legacy, STORE_KIND_FILE), "utf8").trim()).toBe("story");
  });

  test.skipIf(process.platform === "win32")(
    "ensureLayout tolerates read-only volume when creating .store-kind but still rejects mismatch",
    async () => {
      const root = makeSandbox();
      const roLegacy = join(root, "ro-story");
      mkdirSync(join(roLegacy, "generations"), { recursive: true });
      chmodSync(roLegacy, 0o500);
      try {
        await expect(ensureLayout(storePaths(roLegacy))).resolves.toBeUndefined();
      } finally {
        chmodSync(roLegacy, 0o700);
      }

      const roArt = join(root, "ro-art");
      mkdirSync(roArt, { recursive: true });
      writeFileSync(join(roArt, STORE_KIND_FILE), "artwork\n");
      chmodSync(roArt, 0o500);
      try {
        await expect(ensureLayout(storePaths(roArt))).rejects.toBeInstanceOf(StoreKindMismatchError);
      } finally {
        chmodSync(roArt, 0o700);
      }
    },
  );
});

describe("atomic state.json, CAS deduplication & tx isolation", () => {
  test("writes/reads state.json atomically, deduplicates CAS objects, and isolates concurrent tx dirs", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    await ensureArtworkStoreLayout(home);
    expect(await readArtworkState(home)).toBeNull();

    const s1 = makeState("artwork-test-r1--0123456789ab");
    await writeArtworkStateAtomic(home, s1);
    expect(await readArtworkState(home)).toEqual(s1);

    // Concurrent tx directories are isolated: removing one never touches the sibling.
    const txA = await createTxDir(home);
    const txB = await createTxDir(home);
    expect(txA).not.toBe(txB);
    writeFileSync(join(txB, "in-flight.part"), "keep-me");
    rmTemp(txA);
    expect(existsSync(join(txB, "in-flight.part"))).toBe(true);

    // CAS deduplication: first write stores object, second skips overwrite, bad digest/magic rejected.
    const g1 = await installFixtureGen(home, "g1", ["large"]);
    const loaded = (await loadInstalledGeneration(home, g1.dirName))!;
    const art = loaded.index.artworks[0];
    const meta = art.variants.large;
    const objBytes = new Uint8Array(readFileSync(objectPathFor(home, meta.sha256, meta.mime)));

    const dup = await writeCasObject(home, meta.sha256, meta.mime, objBytes, txB);
    expect(dup.written).toBe(false);

    const bogus = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
    await expect(writeCasObject(home, sha256Hex(bogus), "image/webp", bogus, txB)).rejects.toThrow(/魔数/);
    await expect(writeCasObject(home, "f".repeat(64), meta.mime, objBytes, txB)).rejects.toThrow(/摘要/);
  });
});

describe("conservative lock semantics", () => {
  test("active PID blocks even when old, cross-namespace blocks, dead PID & stale ownerless locks are taken over", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    await ensureArtworkStoreLayout(home);

    const ns = processNamespaceContext();
    const lockDir = join(home, ".lock");
    mkdirSync(lockDir);
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({
        pid: process.pid,
        startTime: null,
        bootId: ns?.bootId ?? null,
        pidNs: ns?.pidNs ?? null,
        token: "active-token",
        createdAt: Date.now() - 2 * 60 * 60_000,
      }),
    );
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(lockDir, twoHoursAgo, twoHoursAgo);

    // Must NOT take over a live PID solely due to elapsed time.
    await expect(withArtworkLock(home, async () => "nope", { waitMs: 120 })).rejects.toBeInstanceOf(
      ArtworkLockBusyError,
    );

    // Dead PID in another namespace must still NOT be taken over conservatively.
    const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await child.exited;
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({
        pid: child.pid,
        startTime: "12345",
        bootId: "foreign-boot-id",
        pidNs: "pid:[999999999]",
        token: "foreign-token",
        createdAt: Date.now() - 60_000,
      }),
    );
    await expect(withArtworkLock(home, async () => "nope", { waitMs: 120 })).rejects.toBeInstanceOf(
      ArtworkLockBusyError,
    );

    // Dead PID in the same namespace IS safely taken over.
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({
        pid: child.pid,
        startTime: null,
        bootId: ns?.bootId ?? null,
        pidNs: ns?.pidNs ?? null,
        token: "dead-token",
        createdAt: Date.now(),
      }),
    );
    const taken = await withArtworkLock(home, async () => "ok", { waitMs: 500 });
    expect(taken).toBe("ok");
    expect(existsSync(lockDir)).toBe(false);

    // Ownerless debris older than 10s IS taken over.
    mkdirSync(lockDir);
    const pastGrace = new Date(Date.now() - 15_000);
    utimesSync(lockDir, pastGrace, pastGrace);
    expect(await withArtworkLock(home, async () => 42, { waitMs: 500 })).toBe(42);
    expect(existsSync(lockDir)).toBe(false);
  });
});

describe("leases, safe 3-step prune, rollback, verify, export & disk accounting", () => {
  test("protects dual leased generations across upgrades, aborts on corrupt lease/state, and prunes cleanly after release", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    await ensureArtworkStoreLayout(home);

    const g1 = await installFixtureGen(home, "g1");
    await writeArtworkStateAtomic(home, makeState(g1.dirName));
    const lease1 = await acquireArtworkLease(home, g1.dirName);

    const g2 = await installFixtureGen(home, "g2");
    await writeArtworkStateAtomic(home, makeState(g2.dirName, g1.dirName));
    const lease2 = await acquireArtworkLease(home, g2.dirName);

    const g3 = await installFixtureGen(home, "g3");
    await writeArtworkStateAtomic(home, makeState(g3.dirName, g2.dirName));

    const g1Loaded = (await loadInstalledGeneration(home, g1.dirName))!;
    const deletedArt = g1Loaded.index.artworks.find(
      (a) => a.id === "art:character:potential:chr_0000_fixture:pic_3",
    )!;
    const g1OnlyObj = objectPathFor(home, deletedArt.variants.large.sha256, deletedArt.variants.large.mime);

    // Inject an unreferenced orphan object into objects/ to test evictable bucket & prune.
    const orphanBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad]);
    const orphanSha = sha256Hex(orphanBytes);
    const txOrphan = await createTxDir(home);
    const orphanWritten = await writeCasObject(home, orphanSha, "image/png", orphanBytes, txOrphan);
    expect(orphanWritten.written).toBe(true);

    // 4-bucket accounting while g1 (leased), g2 (previous + leased), g3 (current), and orphan exist.
    const usageBefore = await measureArtworkDiskUsage(home);
    expect(usageBefore.activeLeaseCount).toBe(2);
    expect(usageBefore.protectedSyncBytes).toBeGreaterThan(0);
    expect(usageBefore.rollbackAndLeaseBytes).toBeGreaterThan(0);
    expect(usageBefore.evictableCacheBytes).toBe(orphanBytes.length);
    expect(
      usageBefore.protectedSyncBytes + usageBefore.rollbackAndLeaseBytes + usageBefore.evictableCacheBytes,
    ).toBe(usageBefore.totalObjectsBytes);

    // Corrupted lease file MUST cause prune to abort without deleting anything.
    const corruptLease = join(home, "leases", "corrupt.json");
    writeFileSync(corruptLease, "{broken-json");
    const abortedByLease = await pruneArtworkStore(home);
    expect(abortedByLease.aborted).toBe(true);
    expect(existsSync(orphanWritten.path)).toBe(true);
    expect(existsSync(g1OnlyObj)).toBe(true);
    rmTemp(corruptLease);

    // Corrupted state.json MUST cause prune to abort without deleting anything.
    const savedState = readFileSync(join(home, "state.json"), "utf8");
    writeFileSync(join(home, "state.json"), "not-json");
    const abortedByState = await pruneArtworkStore(home);
    expect(abortedByState.aborted).toBe(true);
    expect(existsSync(orphanWritten.path)).toBe(true);
    writeFileSync(join(home, "state.json"), savedState);

    // While lease1 holds g1, prune removes the orphan object but keeps g1 and its unique object.
    const pruneWithLease = await pruneArtworkStore(home);
    expect(pruneWithLease.aborted).toBe(false);
    expect(pruneWithLease.removedGenerations).toEqual([]);
    expect(pruneWithLease.removedObjects).toBe(1);
    expect(existsSync(orphanWritten.path)).toBe(false);
    expect(existsSync(g1OnlyObj)).toBe(true);
    expect(existsSync(join(home, "generations", g1.dirName))).toBe(true);

    // Release lease1: dry-run previews removing g1 + its unique objects without touching disk.
    await lease1.release();
    expect((await scanLiveArtworkLeases(home)).active).toHaveLength(1);
    const preview = await pruneArtworkStore(home, { dryRun: true });
    expect(preview.aborted).toBe(false);
    expect(preview.removedGenerations).toEqual([g1.dirName]);
    expect(preview.removedObjects).toBeGreaterThan(0);
    expect(existsSync(g1OnlyObj)).toBe(true);

    // Actual prune reclaims g1 and its unique objects, preserving g2 & g3.
    const cleaned = await pruneArtworkStore(home);
    expect(cleaned.aborted).toBe(false);
    expect(cleaned.removedGenerations).toEqual([g1.dirName]);
    expect(cleaned.removedObjects).toBe(preview.removedObjects);
    expect(cleaned.quarantinedRemaining).toBe(0);
    expect(existsSync(g1OnlyObj)).toBe(false);
    expect(existsSync(join(home, "generations", g2.dirName))).toBe(true);
    expect(existsSync(join(home, "generations", g3.dirName))).toBe(true);

    await lease2.release();
  });

  test("supports rollback, deep verify (catching tamper), and verified export", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    await ensureArtworkStoreLayout(home);

    const g1 = await installFixtureGen(home, "g1");
    const g2 = await installFixtureGen(home, "g2");
    await writeArtworkStateAtomic(home, makeState(g2.dirName, g1.dirName));

    // Verify deep passes on pristine store.
    const verified = await verifyArtworkStore(home, { deep: true });
    expect(verified.dirName).toBe(g2.dirName);
    expect(verified.checkedObjects).toBeGreaterThan(0);

    // Export original PNG atomically and verify exact bytes & digest.
    const g2Loaded = (await loadInstalledGeneration(home, g2.dirName))!;
    const targetArt = g2Loaded.index.artworks[0];
    const outFile = join(root, "exports", "out.png");
    const exported = await exportArtworkFromStore(home, targetArt.id, outFile, "original");
    expect(exported.sha256).toBe(targetArt.variants.original.sha256);
    expect(sha256Hex(readFileSync(outFile))).toBe(targetArt.variants.original.sha256);

    // Rollback swaps current <-> previous atomically.
    const rolled = await rollbackArtworkStore(home);
    expect(rolled.current).toBe(g1.dirName);
    expect(rolled.previous).toBe(g2.dirName);
    expect((await verifyArtworkStore(home, { deep: true })).dirName).toBe(g1.dirName);

    // Tampering with one object byte is caught by deep verify.
    const sample = targetArt.variants.large;
    const objPath = objectPathFor(home, sample.sha256, sample.mime);
    const orig = readFileSync(objPath);
    const tampered = Buffer.from(orig);
    tampered[tampered.length - 1] ^= 0xff;
    writeFileSync(objPath, tampered);
    await expect(verifyArtworkStore(home, { deep: true })).rejects.toThrow(/SHA-256|魔数/);
  });
});
