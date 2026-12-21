import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  ARTWORK_FILES, ARTWORK_SCHEMA, ARTWORK_VARIANTS, artworkTag,
  parseArtworkCoverage, parseArtworkIndex, parseArtworkManifest, sliceVerifiedMember,
  type ArtworkManifest, type ArtworkVariantName,
} from "../../src/artwork/contract.js";
import { acquireArtworkLease, scanLiveArtworkLeases } from "../../src/artwork/leases.js";
import {
  ArtworkLockBusyError, inspectStaleArtworkLock, ownerFileName, reclaimStaleArtworkLock,
  withArtworkLock,
} from "../../src/artwork/lock.js";
import { parseQuarantineEntryName, pruneArtworkStore } from "../../src/artwork/prune.js";
import {
  collectSyncedObjects, createTxDir, ensureArtworkStoreLayout, generationDirName,
  loadInstalledGeneration, writeArtworkStateAtomic, writeCasObject,
  type ArtworkStoreState, type ArtworkSyncedFile,
} from "../../src/artwork/store.js";
import { processNamespaceContext } from "../../src/store/process.js";
import { StoreKindMismatchError } from "../../src/store/storeKind.js";
import { rmTemp, tempDir } from "../reading/helpers.js";

const FIXTURE_ROOT = join(import.meta.dir, "..", "fixtures", "artwork");
const FIXTURE_NAMES = ["g1", "g2", "g3"] as const;
const dirs: string[] = [];

afterEach(() => { for (const d of dirs.splice(0)) rmTemp(d); });

function makeSandbox(prefix = "ef-artwork-lp-"): string {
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

describe("Non-Empty Atomic Directory Lock & 3-contender race freedom (B5)", () => {
  test("deterministic 3-contender interleaving (dead lock + A + B + C) causes zero overlap and zero reclaim debris", async () => {
    const root = makeSandbox();
    const home = join(root, "artwork");
    await ensureArtworkStoreLayout(home);

    const ns = processNamespaceContext();
    const lockDir = join(home, ".lock");
    const deadChild = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await deadChild.exited;

    // 1) Dead process D leaves `.lock/owner-dead-D.json`.
    mkdirSync(lockDir);
    const deadOwnerRaw = JSON.stringify({
      pid: deadChild.pid, startTime: null, bootId: ns?.bootId ?? null, pidNs: ns?.pidNs ?? null,
      token: "dead-D", createdAt: Date.now(),
    });
    writeFileSync(join(lockDir, ownerFileName("dead-D")), deadOwnerRaw);

    // Contenders A, B, C all inspect dead lock D concurrently BEFORE any of them reclaims.
    const planA = inspectStaleArtworkLock(lockDir);
    const planB = inspectStaleArtworkLock(lockDir);
    const planC = inspectStaleArtworkLock(lockDir);
    expect(planA?.kind).toBe("dead-owner");
    expect(planB?.kind).toBe("dead-owner");
    expect(planC?.kind).toBe("dead-owner");

    // Contender A wins reclaim and enters critical section via withArtworkLock (installing owner-<tokenA>.json).
    expect(reclaimStaleArtworkLock(lockDir, planA!)).toBe(true);
    expect(existsSync(lockDir)).toBe(false);

    let overlap = 0;
    let maxOverlap = 0;
    await withArtworkLock(home, async () => {
      overlap++;
      maxOverlap = Math.max(maxOverlap, overlap);
      const liveFilesBefore = readdirSync(lockDir);
      expect(liveFilesBefore).toHaveLength(1);
      expect(liveFilesBefore[0]).toMatch(/^owner-.+\.json$/);

      // Delayed B and delayed C execute their stale reclaim plans while A is live inside CS!
      expect(reclaimStaleArtworkLock(lockDir, planB!)).toBe(false);
      expect(reclaimStaleArtworkLock(lockDir, planC!)).toBe(false);

      // A's lock file is completely untouched, and ZERO `.lock.reclaim-*` dirs exist!
      expect(readdirSync(lockDir)).toEqual(liveFilesBefore);
      expect(readdirSync(home).filter((n) => n.startsWith(".lock.reclaim-"))).toEqual([]);

      // Another contender D trying to acquire while A is live MUST block (no overlapping CS!).
      await expect(withArtworkLock(home, async () => {
        overlap++;
        maxOverlap = Math.max(maxOverlap, overlap);
      }, { waitMs: 120 })).rejects.toBeInstanceOf(ArtworkLockBusyError);
      overlap--;
    });
    expect(maxOverlap).toBe(1);
    expect(existsSync(lockDir)).toBe(false);
    expect(readdirSync(home).filter((n) => n.startsWith(".lock."))).toEqual([]);

    // 2) Legacy `owner.json` dead lock is reclaimed safely and cannot clobber a live successor.
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "owner.json"), deadOwnerRaw);
    const legacyPlan = inspectStaleArtworkLock(lockDir);
    expect(legacyPlan).toMatchObject({ kind: "dead-owner", ownerFile: "owner.json" });
    rmTemp(lockDir);
    mkdirSync(lockDir);
    const liveCRaw = JSON.stringify({
      pid: process.pid, startTime: null, bootId: ns?.bootId ?? null, pidNs: ns?.pidNs ?? null,
      token: "live-C", createdAt: Date.now(),
    });
    writeFileSync(join(lockDir, ownerFileName("live-C")), liveCRaw);
    expect(reclaimStaleArtworkLock(lockDir, legacyPlan!)).toBe(false);
    expect(readFileSync(join(lockDir, ownerFileName("live-C")), "utf8")).toBe(liveCRaw);

    // Active PID still blocks even when 2 hours old.
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(lockDir, twoHoursAgo, twoHoursAgo);
    await expect(withArtworkLock(home, async () => "nope", { waitMs: 120 })).rejects.toBeInstanceOf(ArtworkLockBusyError);

    // 3) Ownerless `.lock` past grace + live successor C -> delayed B fails ENOTEMPTY and leaves C intact!
    rmTemp(lockDir);
    mkdirSync(lockDir);
    const pastGrace = new Date(Date.now() - 15_000);
    utimesSync(lockDir, pastGrace, pastGrace);
    const planOwnerless = inspectStaleArtworkLock(lockDir);
    expect(planOwnerless?.kind).toBe("ownerless");
    writeFileSync(join(lockDir, ownerFileName("live-C")), liveCRaw);
    expect(reclaimStaleArtworkLock(lockDir, planOwnerless!)).toBe(false);
    expect(readFileSync(join(lockDir, ownerFileName("live-C")), "utf8")).toBe(liveCRaw);

    // 4) Cross-namespace dead PID still blocked conservatively.
    rmTemp(lockDir);
    mkdirSync(lockDir);
    writeFileSync(
      join(lockDir, ownerFileName("foreign")),
      JSON.stringify({
        pid: deadChild.pid, startTime: "12345", bootId: "foreign-boot", pidNs: "pid:[999999999]",
        token: "foreign", createdAt: Date.now() - 60_000,
      }),
    );
    await expect(withArtworkLock(home, async () => "nope", { waitMs: 120 })).rejects.toBeInstanceOf(ArtworkLockBusyError);

    // 5) Concurrent contenders racing against dead-owner lock execute strictly mutually exclusively.
    rmTemp(lockDir);
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, ownerFileName("dead-race")), deadOwnerRaw);
    let active = 0;
    let concurrentMax = 0;
    const worker = () => withArtworkLock(home, async () => {
      active++;
      concurrentMax = Math.max(concurrentMax, active);
      await Bun.sleep(35);
      active--;
      return "ok";
    }, { waitMs: 2_000 });
    expect(await Promise.all([worker(), worker(), worker()])).toEqual(["ok", "ok", "ok"]);
    expect(concurrentMax).toBe(1);
    expect(existsSync(lockDir)).toBe(false);
    expect(readdirSync(home).filter((n) => n.startsWith(".lock."))).toEqual([]);
  });
});

describe("safe prune hardening (B1/B2/S7)", () => {
  test("strict quarantine name+type validation, ignores regular files in generations/, missing state+quarantine abort, and dry-run zero-mutation", async () => {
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

    // Missing state.json with ONLY quarantine/ non-empty MUST abort fail-closed!
    writeFileSync(join(home, "quarantine", "leftover.tmp"), "data");
    const missingStateQ = await pruneArtworkStore(home);
    expect(missingStateQ.aborted).toBe(true);
    expect(missingStateQ.abortReason).toMatch(/state\.json 缺失/);
    rmTemp(join(home, "quarantine", "leftover.tmp"));

    const g1 = await installFixtureGen(home, "g1");
    const g2 = await installFixtureGen(home, "g2");
    const g3 = await installFixtureGen(home, "g3");

    // Missing state.json while generations/ non-empty MUST abort fail-closed!
    expect((await pruneArtworkStore(home)).aborted).toBe(true);
    expect(existsSync(join(home, "generations", g1.dirName))).toBe(true);

    await writeArtworkStateAtomic(home, makeState(g3.dirName, g2.dirName));
    const lease1 = await acquireArtworkLease(home, g1.dirName);

    // Strict quarantine validator unit checks.
    expect(parseQuarantineEntryName("gen-deadbeef-family-photos")).toBeNull();
    expect(parseQuarantineEntryName(`gen-deadbeef-${g1.dirName}`)).toEqual({ kind: "gen", genDirName: g1.dirName });
    expect(parseQuarantineEntryName(`obj-deadbeef-${"a".repeat(64)}.webp`)).toEqual({
      kind: "obj", objectKey: `aa/${"a".repeat(64)}.webp`,
    });
    expect(parseQuarantineEntryName("obj-deadbeef-notes.txt")).toBeNull();

    // Inject unrelated files & disguised entries that MUST NEVER be deleted!
    writeFileSync(join(home, "generations", "user-notes.txt"), "keep");
    writeFileSync(join(home, "generations", "deadbeef00ff2211"), "regular-file-not-gen-dir");
    writeFileSync(join(home, "objects", "not-a-shard.txt"), "keep");
    mkdirSync(join(home, "quarantine", "gen-deadbeef-family-photos"), { recursive: true });
    writeFileSync(join(home, "quarantine", `gen-deadbeef-${g1.dirName}`), "wrong-type-file-not-dir");
    mkdirSync(join(home, "quarantine", `obj-deadbeef-${"b".repeat(64)}.webp`), { recursive: true });

    // Preexisting valid quarantine entry matching a PROTECTED object (g3) MUST NOT be deleted!
    const g3Loaded = (await loadInstalledGeneration(home, g3.dirName))!;
    const protectedObjKey = [...collectSyncedObjects(g3Loaded).keys()][0]!;
    const protectedObjFile = protectedObjKey.split("/")[1]!;
    const protectedQuarantineObj = join(home, "quarantine", `obj-deadbeef-${protectedObjFile}`);
    writeFileSync(protectedQuarantineObj, "protected-copy");

    // Preexisting valid UNPROTECTED quarantine entry SHOULD be cleaned in Step 3.
    const unprotectedQuarantineObj = join(home, "quarantine", `obj-deadbeef-${"f".repeat(64)}.webp`);
    writeFileSync(unprotectedQuarantineObj, "garbage-copy");

    // Inject dead lease to verify dry-run does NOT delete it (S7).
    const deadChild = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
    await deadChild.exited;
    const ns = processNamespaceContext();
    const deadLeasePath = join(home, "leases", "dead-lease.json");
    writeFileSync(deadLeasePath, JSON.stringify({
      id: "dead-lease", generationDir: g1.dirName, pid: deadChild.pid, startTime: null,
      bootId: ns?.bootId ?? null, pidNs: ns?.pidNs ?? null, createdAt: Date.now(),
    }));

    expect((await scanLiveArtworkLeases(home, { pruneStale: false })).active).toHaveLength(1);
    await lease1.release();

    // Dry-run performs ZERO mutations.
    const dryWithEnvPin = await pruneArtworkStore(home, { dryRun: true, envPin: g1.tag });
    expect(dryWithEnvPin.aborted).toBe(false);
    expect(dryWithEnvPin.removedGenerations).toEqual([]);
    expect(existsSync(deadLeasePath)).toBe(true);
    expect(existsSync(join(home, ".lock"))).toBe(false);

    // Real prune reclaims g1 + unprotected quarantine entry, preserves ALL unrelated / wrong-type / protected entries!
    const cleaned = await pruneArtworkStore(home, { storyHome: join(root, "reading") });
    expect(cleaned.aborted).toBe(false);
    expect(cleaned.removedGenerations).toEqual([g1.dirName]);
    expect(existsSync(deadLeasePath)).toBe(false);
    expect(existsSync(unprotectedQuarantineObj)).toBe(false);
    expect(existsSync(protectedQuarantineObj)).toBe(true);
    expect(existsSync(join(home, "generations", "user-notes.txt"))).toBe(true);
    expect(existsSync(join(home, "generations", "deadbeef00ff2211"))).toBe(true);
    expect(existsSync(join(home, "objects", "not-a-shard.txt"))).toBe(true);
    expect(existsSync(join(home, "quarantine", "gen-deadbeef-family-photos"))).toBe(true);
    expect(existsSync(join(home, "quarantine", `gen-deadbeef-${g1.dirName}`))).toBe(true);
    expect(existsSync(join(home, "quarantine", `obj-deadbeef-${"b".repeat(64)}.webp`))).toBe(true);

    // Missing state.current MUST abort fail-closed!
    await writeArtworkStateAtomic(home, makeState("artwork-9.9-r1--000000000000", g2.dirName));
    const missingCur = await pruneArtworkStore(home);
    expect(missingCur.aborted).toBe(true);
    expect(missingCur.abortReason).toMatch(/不存在/);

    // Overlapping storyHome rejected.
    await expect(pruneArtworkStore(home, { storyHome: home })).rejects.toBeInstanceOf(StoreKindMismatchError);
  });

  test.skipIf(process.platform === "win32")(
    "Step-2 exception (e.g. EACCES on tmp/) ALWAYS restores quarantined generations and objects before throwing",
    async () => {
      const root = makeSandbox();
      const home = join(root, "artwork");
      await ensureArtworkStoreLayout(home);
      const g1 = await installFixtureGen(home, "g1");
      const g2 = await installFixtureGen(home, "g2");
      await writeArtworkStateAtomic(home, makeState(g2.dirName));

      const tmpRoot = join(home, "tmp");
      try {
        await expect(
          pruneArtworkStore(home, {
            onBeforeRecheck: async () => {
              // Verify g1 was moved to quarantine in Step 1, then trigger EACCES in Step 2!
              expect(existsSync(join(home, "generations", g1.dirName))).toBe(false);
              chmodSync(tmpRoot, 0o000);
            },
          }),
        ).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        chmodSync(tmpRoot, 0o700);
      }

      // g1 MUST have been restored out of quarantine back to generations/!
      expect(existsSync(join(home, "generations", g1.dirName))).toBe(true);
      expect(readdirSync(join(home, "quarantine"))).toEqual([]);
    },
  );
});
