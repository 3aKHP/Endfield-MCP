/**
 * Artwork synchronization (`syncArtwork`) and zero-network offline import
 * (`importArtwork`) for `efdp-artwork/v1`.
 *
 * Metadata validation, disk pre-check, durable tx-intent recording, part
 * acquisition, and active-member staging run inside `<home>/tmp/tx-<uuid>/`
 * outside `<home>/.lock`. Only CAS commit, immutable generation publication,
 * pre-promotion verification, and atomic `state.json` promotion hold `.lock`.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_RETRY_DELAY_MS,
  DEFAULT_RETRY_BASE_MS,
  type ReleaseClientOptions,
  type RetryOptions,
} from "../api/readingRelease.js";
import { withFsRetry } from "../store/fsRetry.js";
import { assertNotSymlink } from "../store/storeKind.js";
import {
  FIRST_ARTWORK_RELEASE,
  assertAnchoredArtworkManifest,
  type FirstArtworkReleaseAnchor,
} from "./anchor.js";
import { partBucketKey } from "./constants.js";
import {
  ARTWORK_COVERAGE_MAX_BYTES, ARTWORK_FILES, ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_MANIFEST_MAX_BYTES, ARTWORK_SCHEMA, parseArtworkTag,
  type ArtworkPartRecord, type ArtworkVariantName,
} from "./contract.js";
import { withArtworkLock } from "./lock.js";
import {
  DEFAULT_ARTWORK_REPO, discoverArtworkReleases, downloadArtworkAsset,
  partDownloadUrl, selectTargetArtworkRelease,
} from "./release.js";
import {
  checkArtworkDiskSpace, commitStagedObjectsToCas, createImmutableGenerationDirName,
  createTxDir, ensureArtworkStoreLayout, estimateSyncDiskNeed,
  loadInstalledGeneration, readArtworkState, verifyRequiredCasObjects,
  writeArtworkStateAtomic, writeTxIntent,
  type ArtworkStoreState, type ArtworkSyncedEntry, type ArtworkSyncedFile,
} from "./store.js";
import {
  assertNotDowngrade, collectRequiredScopeObjects, extractTagFromDirName,
  extractVerifiedPartMembers, MissingLocalFileError, planCasAcquisition, readBoundedLocalFile,
  resolveSubscriptions, validateAndDecodePackage, validateSyncPinFlags,
  type MissingMember, type ScopeRef, type ScopeStats,
  type SubscriptionPlan, type VerifiedPackage,
} from "./syncPlan.js";

export const DEFAULT_SYNC_TIMEOUT_MINUTES = 15;
const MAX_SYNC_TIMEOUT_MINUTES = 24 * 60;

export interface ImportArtworkOptions {
  storyHome?: string;
  groups?: string[];
  replaceGroups?: boolean;
  includeOriginal?: boolean;
  envPin?: string | null;
  /** Additional local directories searched for reused historical part ZIPs during offline import. */
  extraPartsDirs?: readonly string[];
  /** Optional free-bytes probe override for deterministic disk-guard tests. */
  freeBytes?: (path: string) => Promise<number>;
}

export interface SyncArtworkOptions extends ImportArtworkOptions {
  repo?: string;
  pin?: string | null;
  unpin?: boolean;
  /** Overall deadline in minutes for release discovery and asset downloads (default 15). */
  timeoutMinutes?: number;
  releaseClient?: ReleaseClientOptions;
  partUrlBase?: string;
  /** Optional override for first-release anchor verification (defaults to `FIRST_ARTWORK_RELEASE`). */
  anchor?: FirstArtworkReleaseAnchor;
}

export interface SyncArtworkOutcome {
  tag: string;
  generation: string;
  dirName: string;
  downloadedParts: number;
  downloadedBytes: number;
  objectsWritten: number;
  objectsReusedFromCas: number;
  syncedScopes: Array<{ group: string; variant: ArtworkVariantName }>;
}

type PinUpdate = { kind: "keep" } | { kind: "set"; value: string | null };

function buildSyncDeadlineSignal(options: SyncArtworkOptions): AbortSignal {
  const minutes = options.timeoutMinutes ?? DEFAULT_SYNC_TIMEOUT_MINUTES;
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_SYNC_TIMEOUT_MINUTES) {
    throw new Error(`--timeout 必须是 0 到 ${MAX_SYNC_TIMEOUT_MINUTES} 之间的有效分钟数`);
  }
  const deadline = AbortSignal.timeout(Math.ceil(minutes * 60_000));
  return options.releaseClient?.signal
    ? AbortSignal.any([options.releaseClient.signal, deadline])
    : deadline;
}

async function publishGenerationLocked(
  home: string,
  txDir: string,
  stagedDir: string,
  pkg: VerifiedPackage,
  sub: SubscriptionPlan,
  scopeStats: Map<string, ScopeStats>,
  meta: {
    source: "sync" | "import";
    replaceGroups: boolean;
    pinUpdate: PinUpdate;
    envPin: string | null;
  },
): Promise<{ dirName: string; syncedScopes: ScopeRef[]; committed: number; reused: number }> {
  return withArtworkLock(home, async () => {
    const live = await readArtworkState(home);
    if (meta.envPin && meta.pinUpdate.kind === "set") {
      throw new Error(`已通过 EF_ARTWORK_PIN 锁定发布标签（${meta.envPin}），拒绝同时修改持久化 pin`);
    }

    const effectivePin =
      meta.envPin ?? (meta.pinUpdate.kind === "set" ? meta.pinUpdate.value : (live?.pin ?? null));
    if (effectivePin !== null && effectivePin !== pkg.tag) {
      throw new Error(
        `提交期间存储已被锁定至 ${effectivePin}，与当前待提交版本 ${pkg.tag} 冲突，已拒绝覆盖`,
      );
    }

    const liveCurrentGen = live?.current
      ? await loadInstalledGeneration(home, live.current)
      : null;

    if (meta.source === "sync" && effectivePin === null && live?.current) {
      const liveTag = liveCurrentGen?.tag ?? extractTagFromDirName(live.current);
      if (liveTag) assertNotDowngrade(pkg.tag, liveTag);
    }

    const available = new Set(pkg.manifest.groups);
    const liveGroups = (live?.subscriptions.groups ?? []).filter((g) => available.has(g));
    const finalGroups = meta.replaceGroups
      ? [...sub.groups]
      : [...new Set([...liveGroups, ...sub.groups])];
    const finalIncludeOriginal =
      Boolean(live?.subscriptions.includeOriginal) || sub.includeOriginal;

    const now = Date.now();
    const entryMap = new Map<string, ArtworkSyncedEntry>();
    if (!meta.replaceGroups && liveCurrentGen && liveCurrentGen.generation === pkg.manifest.generation) {
      for (const e of liveCurrentGen.synced.entries) entryMap.set(`${e.group}:${e.variant}`, e);
    }
    for (const s of sub.scopes) {
      const key = `${s.group}:${s.variant}`;
      const stats = scopeStats.get(key);
      entryMap.set(key, {
        group: s.group,
        variant: s.variant,
        syncedAt: now,
        source: meta.source,
        objectCount: stats?.shas.size ?? 0,
        totalBytes: stats?.totalBytes ?? 0,
      });
    }

    // B7: Abort cleanly if concurrent writes expanded live subscriptions beyond
    // what our staged + same-generation live scopes actually satisfy.
    const finalVariants: ArtworkVariantName[] = finalIncludeOriginal
      ? ["preview", "large", "original"]
      : ["preview", "large"];
    const requiredScopeKeys: string[] = [];
    for (const g of finalGroups) {
      for (const v of finalVariants) requiredScopeKeys.push(`${g}:${v}`);
    }
    const missingScopes = requiredScopeKeys.filter((k) => !entryMap.has(k));
    if (missingScopes.length > 0) {
      throw new Error(
        `并发写入导致订阅范围发生变化（本次提交缺少已同步范围：${missingScopes.join(", ")}），已安全中止提交，请重试同步`,
      );
    }

    const commitRes = await commitStagedObjectsToCas(home, stagedDir);

    const syncedFile: ArtworkSyncedFile = {
      schema: ARTWORK_SCHEMA,
      generation: pkg.manifest.generation,
      tag: pkg.tag,
      entries: requiredScopeKeys.map((k) => entryMap.get(k)!),
    };

    // B3/B4: Deep-verify every required CAS object BEFORE exposing the
    // candidate generation under `generations/` so failed verification only
    // cleans up private `txDir` staging and never touches a visible/leased dir.
    await verifyRequiredCasObjects(
      home,
      { index: pkg.index, synced: syncedFile },
      { deep: true },
    );

    const genRoot = join(home, "generations");
    await assertNotSymlink(genRoot, "generations");
    const dirName = createImmutableGenerationDirName(pkg.tag, pkg.manifest.generation);
    const genDir = join(genRoot, dirName);
    const stageGenDir = join(txDir, `gen-${randomUUID()}`);
    await mkdir(stageGenDir, { recursive: true });
    const genFiles: Array<[string, Uint8Array | string]> = [
      [ARTWORK_FILES.manifest, pkg.manifestBytes],
      [ARTWORK_FILES.index, pkg.indexBytes],
      [ARTWORK_FILES.coverage, pkg.coverageBytes],
      ["synced.json", `${JSON.stringify(syncedFile, null, 2)}\n`],
    ];
    for (const [name, content] of genFiles) await writeFile(join(stageGenDir, name), content);
    await withFsRetry(() => rename(stageGenDir, genDir));

    const isSameGeneration =
      liveCurrentGen !== null &&
      liveCurrentGen.generation === pkg.manifest.generation &&
      liveCurrentGen.tag === pkg.tag;
    const previous =
      live?.current && live.current !== dirName && !isSameGeneration
        ? live.current
        : (live?.previous ?? null);

    await writeArtworkStateAtomic(home, {
      schema: ARTWORK_SCHEMA,
      current: dirName,
      previous,
      pin: meta.pinUpdate.kind === "set" ? meta.pinUpdate.value : (live?.pin ?? null),
      subscriptions: { groups: finalGroups, includeOriginal: finalIncludeOriginal },
      updatedAt: now,
    });

    return {
      dirName,
      syncedScopes: syncedFile.entries.map((e) => ({ group: e.group, variant: e.variant })),
      committed: commitRes.committed,
      reused: commitRes.reused,
    };
  });
}

async function installVerifiedPackage(
  home: string,
  txDir: string,
  existingState: ArtworkStoreState | null,
  pkg: VerifiedPackage,
  meta: {
    source: "sync" | "import";
    options: ImportArtworkOptions;
    pinUpdate: PinUpdate;
    envPin: string | null;
  },
  acquirePart: (part: ArtworkPartRecord) => Promise<{ zipBytes: Uint8Array; downloadedBytes: number }>,
): Promise<SyncArtworkOutcome> {
  const sub = resolveSubscriptions(existingState, pkg.manifest, meta.options);
  const { requiredObjects } = collectRequiredScopeObjects(pkg.index, sub.scopes);
  // B3: Record durable tx-intent BEFORE inspecting/relying on local CAS or
  // estimating disk space so concurrent prune never reclaims reusable objects.
  await writeTxIntent(txDir, { objects: [...requiredObjects.keys()] });

  const { objectsToStage, missingByPart, reusedKeys, scopeStats } = await planCasAcquisition(
    home,
    pkg.index,
    sub.scopes,
  );
  const partsByBucket = new Map(
    pkg.manifest.parts.map((p) => [partBucketKey(p.group, p.variant, p.sha256), p]),
  );

  const pendingParts: Array<{ part: ArtworkPartRecord; missingMembers: Map<string, MissingMember> }> = [];
  for (const [bucketKey, missingMembers] of missingByPart) {
    const part = partsByBucket.get(bucketKey);
    if (!part) throw new Error(`索引引用了清单中不存在的分片：${bucketKey}`);
    pendingParts.push({ part, missingMembers });
  }

  const pendingPartSizes = meta.source === "sync" ? pendingParts.map((p) => p.part.bytes) : [];
  const neededBytes = await estimateSyncDiskNeed(home, objectsToStage, pendingPartSizes);
  await checkArtworkDiskSpace(home, neededBytes, { freeBytes: meta.options.freeBytes });

  const stagedDir = join(txDir, "staged-objects");
  let downloadedParts = 0;
  let downloadedBytes = 0;

  for (const { part, missingMembers } of pendingParts) {
    const acquired = await acquirePart(part);
    if (acquired.downloadedBytes > 0) {
      downloadedParts++;
      downloadedBytes += acquired.downloadedBytes;
    }
    await extractVerifiedPartMembers(stagedDir, part, acquired.zipBytes, missingMembers);
  }

  const published = await publishGenerationLocked(home, txDir, stagedDir, pkg, sub, scopeStats, {
    source: meta.source,
    replaceGroups: Boolean(meta.options.replaceGroups),
    pinUpdate: meta.pinUpdate,
    envPin: meta.envPin,
  });

  return {
    tag: pkg.tag,
    generation: pkg.manifest.generation,
    dirName: published.dirName,
    downloadedParts,
    downloadedBytes,
    objectsWritten: published.committed,
    objectsReusedFromCas: reusedKeys.size + published.reused,
    syncedScopes: published.syncedScopes,
  };
}

async function withTxDir<T>(home: string, run: (txDir: string) => Promise<T>): Promise<T> {
  const txDir = await createTxDir(home);
  try {
    return await run(txDir);
  } finally {
    await withFsRetry(() => rm(txDir, { recursive: true, force: true })).catch(() => undefined);
  }
}

async function downloadToBytes(
  url: string,
  destPath: string,
  maxBytes: number,
  dlOpts: { fetcher?: typeof fetch; signal?: AbortSignal } & RetryOptions,
): Promise<{ bytes: Uint8Array; downloadedBytes: number }> {
  const downloadedBytes = await downloadArtworkAsset(url, destPath, maxBytes, dlOpts);
  return { bytes: new Uint8Array(await readFile(destPath)), downloadedBytes };
}

/**
 * Synchronize artwork metadata and subscribed asset scopes from GitHub Releases
 * into `<home>` with CAS deduplication, tx-intent GC protection, and immutable
 * generation switching.
 */
export async function syncArtwork(home: string, options: SyncArtworkOptions = {}): Promise<SyncArtworkOutcome> {
  const repo = options.repo ?? DEFAULT_ARTWORK_REPO;
  validateSyncPinFlags(options);
  const signal = buildSyncDeadlineSignal(options);
  await ensureArtworkStoreLayout(home, options.storyHome);

  const retryOpts: RetryOptions = {
    maxRetries: options.releaseClient?.maxRetries ?? DEFAULT_MAX_RETRIES,
    retryBaseDelayMs: options.releaseClient?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS,
    maxRetryDelayMs: options.releaseClient?.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
  };
  const clientOpts: ReleaseClientOptions = { ...options.releaseClient, ...retryOpts, signal };

  const existingState = await readArtworkState(home);
  const persistedPin = options.unpin
    ? null
    : options.pin !== undefined
      ? options.pin
      : (existingState?.pin ?? null);
  const effectivePin = options.envPin ?? persistedPin;
  const releaseMap = await discoverArtworkReleases(repo, clientOpts);
  const target = selectTargetArtworkRelease(releaseMap, effectivePin);
  if (!target) throw new Error(`发布仓 ${repo} 中尚未找到可用的图片正式发布版本`);

  if (effectivePin === null && existingState?.current) {
    const existingGen = await loadInstalledGeneration(home, existingState.current);
    const existingTag = existingGen?.tag ?? extractTagFromDirName(existingState.current);
    if (existingTag) assertNotDowngrade(target.tag, existingTag);
  }

  const manifestAsset = target.assets.get(ARTWORK_FILES.manifest);
  const coverageAsset = target.assets.get(ARTWORK_FILES.coverage);
  const indexGzAsset = target.assets.get(ARTWORK_FILES.indexGzip);
  if (!manifestAsset || !coverageAsset || !indexGzAsset) {
    throw new Error(`发布 ${target.tag} 缺少清单、索引或覆盖统计元数据文件`);
  }

  return withTxDir(home, async (txDir) => {
    const dlOpts = { fetcher: clientOpts.fetcher, signal, ...retryOpts };
    const mRes = await downloadToBytes(manifestAsset.url, join(txDir, ARTWORK_FILES.manifest), ARTWORK_MANIFEST_MAX_BYTES, dlOpts);
    assertAnchoredArtworkManifest(repo, target.tag, mRes.bytes, options.anchor ?? FIRST_ARTWORK_RELEASE);
    const cRes = await downloadToBytes(coverageAsset.url, join(txDir, ARTWORK_FILES.coverage), ARTWORK_COVERAGE_MAX_BYTES, dlOpts);
    const iRes = await downloadToBytes(indexGzAsset.url, join(txDir, ARTWORK_FILES.indexGzip), ARTWORK_INDEX_GZIP_MAX_BYTES, dlOpts);
    const pkg = validateAndDecodePackage(mRes.bytes, cRes.bytes, iRes.bytes, target.tag);
    const pinUpdate: PinUpdate = options.unpin
      ? { kind: "set", value: null }
      : options.pin !== undefined
        ? { kind: "set", value: options.pin }
        : { kind: "keep" };

    return installVerifiedPackage(
      home, txDir, existingState, pkg,
      { source: "sync", options, pinUpdate, envPin: options.envPin ?? null },
      async (part) => {
        const url = partDownloadUrl(repo, part, releaseMap, options.partUrlBase);
        const partPath = join(txDir, `part-${part.sha256}.zip`);
        try {
          const res = await downloadToBytes(url, partPath, part.bytes, dlOpts);
          return { zipBytes: res.bytes, downloadedBytes: res.downloadedBytes };
        } finally {
          await withFsRetry(() => rm(partPath, { force: true })).catch(() => undefined);
        }
      },
    );
  });
}

/**
 * Zero-network offline import from a local artwork package directory per
 * `efdp-artwork/v1` §8.2. Verified local CAS objects skip requiring old parts.
 */
export async function importArtwork(
  home: string,
  localDir: string,
  options: ImportArtworkOptions = {},
): Promise<SyncArtworkOutcome> {
  if (options.envPin && !parseArtworkTag(options.envPin)) {
    throw new Error(`EF_ARTWORK_PIN 标签格式无效：${options.envPin}`);
  }
  await ensureArtworkStoreLayout(home, options.storyHome);
  if (!localDir || !localDir.trim()) {
    throw new Error("本地导入目录路径不能为空");
  }
  const resolvedDir = resolve(localDir);
  await assertNotSymlink(resolvedDir, "本地导入目录");
  const extraSearchDirs: string[] = [];
  for (const rawDir of options.extraPartsDirs ?? []) {
    if (!rawDir || !rawDir.trim()) {
      throw new Error("extraPartsDirs 包含空目录路径");
    }
    const resolvedExtra = resolve(rawDir);
    await assertNotSymlink(resolvedExtra, "历史分片目录");
    extraSearchDirs.push(resolvedExtra);
  }
  const searchDirs = [resolvedDir, ...extraSearchDirs];
  const existingState = await readArtworkState(home);
  const [mBytes, cBytes, iGzBytes] = await Promise.all([
    readBoundedLocalFile(join(resolvedDir, ARTWORK_FILES.manifest), ARTWORK_MANIFEST_MAX_BYTES, ARTWORK_FILES.manifest),
    readBoundedLocalFile(join(resolvedDir, ARTWORK_FILES.coverage), ARTWORK_COVERAGE_MAX_BYTES, ARTWORK_FILES.coverage),
    readBoundedLocalFile(join(resolvedDir, ARTWORK_FILES.indexGzip), ARTWORK_INDEX_GZIP_MAX_BYTES, ARTWORK_FILES.indexGzip),
  ]);
  const pkg = validateAndDecodePackage(mBytes, cBytes, iGzBytes);
  const activePin = options.envPin ?? existingState?.pin ?? null;
  if (activePin && pkg.tag !== activePin) {
    throw new Error(`本地导入包标签 ${pkg.tag} 与锁定标签 ${activePin} 不一致，已拒绝导入`);
  }

  return withTxDir(home, (txDir) =>
    installVerifiedPackage(
      home, txDir, existingState, pkg,
      { source: "import", options, pinUpdate: { kind: "keep" }, envPin: options.envPin ?? null },
      async (part) => {
        for (const dir of searchDirs) {
          const candidatePath = join(dir, part.asset);
          try {
            return {
              zipBytes: await readBoundedLocalFile(candidatePath, part.bytes, part.asset),
              downloadedBytes: 0,
            };
          } catch (err) {
            if (err instanceof MissingLocalFileError) continue;
            throw err;
          }
        }
        throw new Error(
          `本地导入目录缺少依赖分片 ${part.asset}（来自发布 ${part.releaseTag}），且本地对象仓尚未包含所需对象`,
        );
      },
    ),
  );
}
