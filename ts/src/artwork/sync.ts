/**
 * Artwork synchronization (`syncArtwork`) and zero-network offline import
 * (`importArtwork`) for `efdp-artwork/v1`.
 *
 * Metadata validation, CAS hit checks, part acquisition, and active-member
 * extraction run inside an isolated `<home>/tmp/tx-<uuid>/` directory outside
 * `<home>/.lock`; only generation publication and `state.json` hold the lock.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import type { ReleaseClientOptions } from "../api/readingRelease.js";
import { withFsRetry } from "../reading/fsRetry.js";
import {
  ARTWORK_COVERAGE_MAX_BYTES, ARTWORK_FILES, ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_INDEX_MAX_BYTES, ARTWORK_MANIFEST_MAX_BYTES, ARTWORK_SCHEMA,
  ARTWORK_VARIANTS, artworkTag, hasValidImageMagic, parseArtworkCoverage,
  parseArtworkIndex, parseArtworkManifest, parseArtworkTag, sha256Hex,
  sliceVerifiedMember, validateArtworkPackage, verifyStoreZip,
  type ArtworkIndex, type ArtworkManifest,
  type ArtworkPartRecord, type ArtworkVariantName,
} from "./contract.js";
import { withArtworkLock } from "./lock.js";
import {
  DEFAULT_ARTWORK_REPO, discoverArtworkReleases, downloadArtworkAsset,
  partDownloadUrl, selectTargetArtworkRelease,
} from "./release.js";
import {
  createTxDir, ensureArtworkStoreLayout, generationDirName,
  loadInstalledGeneration, objectPathFor, readArtworkState,
  writeArtworkStateAtomic, writeCasObject,
  type ArtworkStoreState, type ArtworkSyncedEntry, type ArtworkSyncedFile,
} from "./store.js";

export interface ImportArtworkOptions {
  storyHome?: string;
  groups?: string[];
  replaceGroups?: boolean;
  includeOriginal?: boolean;
  envPin?: string | null;
}

export interface SyncArtworkOptions extends ImportArtworkOptions {
  repo?: string;
  pin?: string | null;
  unpin?: boolean;
  releaseClient?: ReleaseClientOptions;
  partUrlBase?: string;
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

interface VerifiedPackage {
  tag: string;
  manifest: ArtworkManifest;
  index: ArtworkIndex;
  manifestBytes: Uint8Array;
  indexBytes: Uint8Array;
  coverageBytes: Uint8Array;
}

type MissingMember = { sha256: string; mime: "image/webp" | "image/png"; member: string; offset: number; bytes: number };
type PinUpdate = { kind: "keep" } | { kind: "set"; value: string | null };
type ScopeRef = { group: string; variant: ArtworkVariantName };
type ScopeStats = { shas: Set<string>; totalBytes: number };

function parseJsonStrict(bytes: Uint8Array, label: string): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Error(`${label} 不是合法的 JSON`);
  }
}

function validateAndDecodePackage(
  manifestBytes: Uint8Array,
  coverageBytes: Uint8Array,
  indexGzBytes: Uint8Array,
  expectedTag?: string,
): VerifiedPackage {
  const manifest = parseArtworkManifest(parseJsonStrict(manifestBytes, ARTWORK_FILES.manifest));
  const tag = artworkTag(manifest.versions.res, manifest.revision);
  if (expectedTag && tag !== expectedTag) {
    throw new Error(`图片清单声明标签 ${tag} 与发布标签 ${expectedTag} 不一致`);
  }
  if (coverageBytes.length !== manifest.coverage.bytes || sha256Hex(coverageBytes) !== manifest.coverage.sha256) {
    throw new Error(`${ARTWORK_FILES.coverage} 体积或 SHA-256 与清单不一致`);
  }
  if (indexGzBytes.length !== manifest.index.gzipBytes || sha256Hex(indexGzBytes) !== manifest.index.gzipSha256) {
    throw new Error(`${ARTWORK_FILES.indexGzip} 体积或 SHA-256 与清单不一致`);
  }
  let indexBytes: Uint8Array;
  try {
    indexBytes = new Uint8Array(gunzipSync(indexGzBytes, { maxOutputLength: ARTWORK_INDEX_MAX_BYTES }));
  } catch {
    throw new Error(`${ARTWORK_FILES.indexGzip} 解压失败或超过 64 MiB 安全上限`);
  }
  if (indexBytes.length !== manifest.index.bytes || sha256Hex(indexBytes) !== manifest.index.sha256) {
    throw new Error(`${ARTWORK_FILES.index} 解压后体积或 SHA-256 与清单不一致`);
  }
  const coverage = parseArtworkCoverage(parseJsonStrict(coverageBytes, ARTWORK_FILES.coverage));
  const index = parseArtworkIndex(parseJsonStrict(indexBytes, ARTWORK_FILES.index));
  validateArtworkPackage(manifest, index, coverage);
  return { tag, manifest, index, manifestBytes, indexBytes, coverageBytes };
}

function resolveSubscriptions(
  existing: ArtworkStoreState | null,
  manifest: ArtworkManifest,
  options: Pick<ImportArtworkOptions, "groups" | "replaceGroups" | "includeOriginal">,
): { groups: string[]; includeOriginal: boolean; scopes: ScopeRef[] } {
  const available = new Set(manifest.groups);
  const requested = options.groups
    ? [...new Set(options.groups.map((g) => g.trim()).filter(Boolean))]
    : undefined;
  if (requested) {
    if (requested.length === 0) throw new Error("订阅分组列表不能为空");
    for (const g of requested) {
      if (!available.has(g)) {
        throw new Error(`发布清单中不包含分组「${g}」（可用：${manifest.groups.join(", ")}）`);
      }
    }
  }
  const prevGroups = (existing?.subscriptions.groups ?? []).filter((g) => available.has(g));
  const groups = options.replaceGroups
    ? (requested ?? [...manifest.groups])
    : requested
      ? [...new Set([...prevGroups, ...requested])]
      : prevGroups.length > 0 ? prevGroups : [...manifest.groups];

  const prevOrig = existing?.subscriptions.includeOriginal ?? false;
  const includeOriginal =
    options.includeOriginal !== undefined
      ? options.replaceGroups ? options.includeOriginal : prevOrig || options.includeOriginal
      : prevOrig;

  const variants: ArtworkVariantName[] = includeOriginal ? ["preview", "large", "original"] : ["preview", "large"];
  return { groups, includeOriginal, scopes: groups.flatMap((group) => variants.map((variant) => ({ group, variant }))) };
}

async function isValidCasObject(home: string, sha256: string, mime: "image/webp" | "image/png", bytes: number): Promise<boolean> {
  try {
    const data = new Uint8Array(await readFile(objectPathFor(home, sha256, mime)));
    return data.length === bytes && hasValidImageMagic(data, mime) && sha256Hex(data) === sha256;
  } catch {
    return false;
  }
}

async function planCasAcquisition(home: string, index: ArtworkIndex, scopes: readonly ScopeRef[]) {
  const scopeSet = new Set(scopes.map((s) => `${s.group}:${s.variant}`));
  const scopeStats = new Map<string, ScopeStats>([...scopeSet].map((k) => [k, { shas: new Set(), totalBytes: 0 }]));
  const casValidCache = new Map<string, boolean>();
  const reusedKeys = new Set<string>();
  const missingByPart = new Map<string, Map<string, MissingMember>>();

  for (const art of index.artworks) {
    for (const variantName of ARTWORK_VARIANTS) {
      const scopeKey = `${art.group}:${variantName}`;
      if (!scopeSet.has(scopeKey)) continue;
      const v = art.variants[variantName];
      const stats = scopeStats.get(scopeKey)!;
      if (!stats.shas.has(v.sha256)) {
        stats.shas.add(v.sha256);
        stats.totalBytes += v.bytes;
      }
      const objKey = `${v.sha256}:${v.mime}`;
      let valid = casValidCache.get(objKey);
      if (valid === undefined) {
        valid = await isValidCasObject(home, v.sha256, v.mime, v.bytes);
        casValidCache.set(objKey, valid);
      }
      if (valid) {
        reusedKeys.add(objKey);
      } else {
        const partMap = missingByPart.get(v.partSha256) ?? new Map<string, MissingMember>();
        missingByPart.set(v.partSha256, partMap);
        if (!partMap.has(v.member)) {
          partMap.set(v.member, { sha256: v.sha256, mime: v.mime, member: v.member, offset: v.offset, bytes: v.bytes });
        }
      }
    }
  }
  return { missingByPart, reusedKeys, scopeStats };
}

async function extractVerifiedPartMembers(
  home: string, txDir: string, part: ArtworkPartRecord,
  zipBytes: Uint8Array, members: ReadonlyMap<string, MissingMember>,
): Promise<{ written: number; reused: number }> {
  if (zipBytes.length !== part.bytes || sha256Hex(zipBytes) !== part.sha256) {
    throw new Error(`分片 ${part.asset} 体积或 SHA-256 校验失败`);
  }
  const entries = verifyStoreZip(zipBytes, { verifyPayloads: false });
  if (entries.length !== part.members) {
    throw new Error(`分片 ${part.asset} 成员总数不匹配（期望 ${part.members}，实际 ${entries.length}）`);
  }
  const byMember = new Map(entries.map((e) => [e.member, e]));
  let written = 0;
  let reused = 0;
  for (const m of members.values()) {
    const entry = byMember.get(m.member);
    if (!entry || entry.offset !== m.offset || entry.bytes !== m.bytes || entry.sha256 !== m.sha256 || entry.mime !== m.mime) {
      throw new Error(`分片 ${part.asset} 成员 ${m.member} 定位信息与索引不一致`);
    }
    const payload = sliceVerifiedMember(zipBytes, m.member, m.offset, m.bytes);
    const res = await writeCasObject(home, m.sha256, m.mime, payload, txDir);
    if (res.written) written++;
    else reused++;
  }
  return { written, reused };
}

async function writeFileAtomic(target: string, content: Uint8Array | string, txDir: string): Promise<void> {
  const staged = join(txDir, `stage-${randomUUID()}.tmp`);
  try {
    await writeFile(staged, content);
    await withFsRetry(() => rename(staged, target));
  } catch (err) {
    await withFsRetry(() => rm(staged, { force: true })).catch(() => undefined);
    throw err;
  }
}

async function publishGenerationLocked(
  home: string, txDir: string, pkg: VerifiedPackage, dirName: string,
  sub: { groups: string[]; includeOriginal: boolean; scopes: ScopeRef[] },
  scopeStats: Map<string, ScopeStats>,
  meta: { source: "sync" | "import"; replaceGroups: boolean; pinUpdate: PinUpdate },
): Promise<ScopeRef[]> {
  return withArtworkLock(home, async () => {
    const now = Date.now();
    const genDir = join(home, "generations", dirName);
    const existingGen = await loadInstalledGeneration(home, dirName);
    const entryMap = new Map<string, ArtworkSyncedEntry>();
    if (existingGen && !meta.replaceGroups) {
      for (const e of existingGen.synced.entries) entryMap.set(`${e.group}:${e.variant}`, e);
    }
    for (const s of sub.scopes) {
      const key = `${s.group}:${s.variant}`;
      const stats = scopeStats.get(key);
      entryMap.set(key, {
        group: s.group, variant: s.variant, syncedAt: now, source: meta.source,
        objectCount: stats?.shas.size ?? 0, totalBytes: stats?.totalBytes ?? 0,
      });
    }
    const syncedFile: ArtworkSyncedFile = {
      schema: ARTWORK_SCHEMA, generation: pkg.manifest.generation, tag: pkg.tag, entries: [...entryMap.values()],
    };
    const syncedJson = `${JSON.stringify(syncedFile, null, 2)}\n`;

    const genFiles: Array<[string, Uint8Array | string]> = [
      [ARTWORK_FILES.manifest, pkg.manifestBytes],
      [ARTWORK_FILES.index, pkg.indexBytes],
      [ARTWORK_FILES.coverage, pkg.coverageBytes],
      ["synced.json", syncedJson],
    ];
    if (await stat(genDir).then((s) => s.isDirectory()).catch(() => false)) {
      for (const [name, content] of genFiles) await writeFileAtomic(join(genDir, name), content, txDir);
    } else {
      const stageDir = join(txDir, `gen-${randomUUID()}`);
      await mkdir(stageDir, { recursive: true });
      for (const [name, content] of genFiles) await writeFile(join(stageDir, name), content);
      await withFsRetry(() => rename(stageDir, genDir));
    }

    const live = await readArtworkState(home);
    const previous = live?.current && live.current !== dirName ? live.current : (live?.previous ?? null);
    await writeArtworkStateAtomic(home, {
      schema: ARTWORK_SCHEMA, current: dirName, previous,
      pin: meta.pinUpdate.kind === "set" ? meta.pinUpdate.value : (live?.pin ?? null),
      subscriptions: { groups: sub.groups, includeOriginal: sub.includeOriginal },
      updatedAt: now,
    });
    return syncedFile.entries.map((e) => ({ group: e.group, variant: e.variant }));
  });
}

async function installVerifiedPackage(
  home: string, txDir: string, existingState: ArtworkStoreState | null, pkg: VerifiedPackage,
  meta: { source: "sync" | "import"; options: ImportArtworkOptions; pinUpdate: PinUpdate },
  acquirePart: (part: ArtworkPartRecord) => Promise<{ zipBytes: Uint8Array; downloadedBytes: number }>,
): Promise<SyncArtworkOutcome> {
  const sub = resolveSubscriptions(existingState, pkg.manifest, meta.options);
  const { missingByPart, reusedKeys, scopeStats } = await planCasAcquisition(home, pkg.index, sub.scopes);
  const partsBySha = new Map(pkg.manifest.parts.map((p) => [p.sha256, p]));

  let downloadedParts = 0;
  let downloadedBytes = 0;
  let objectsWritten = 0;
  let objectsReusedFromCas = reusedKeys.size;

  for (const [partSha, missingMembers] of missingByPart) {
    const part = partsBySha.get(partSha);
    if (!part) throw new Error(`索引引用了清单中不存在的分片：${partSha}`);
    const acquired = await acquirePart(part);
    if (acquired.downloadedBytes > 0) {
      downloadedParts++;
      downloadedBytes += acquired.downloadedBytes;
    }
    const extracted = await extractVerifiedPartMembers(home, txDir, part, acquired.zipBytes, missingMembers);
    objectsWritten += extracted.written;
    objectsReusedFromCas += extracted.reused;
  }

  const dirName = generationDirName(pkg.tag, pkg.manifest.generation);
  const syncedScopes = await publishGenerationLocked(home, txDir, pkg, dirName, sub, scopeStats, {
    source: meta.source, replaceGroups: Boolean(meta.options.replaceGroups), pinUpdate: meta.pinUpdate,
  });
  return {
    tag: pkg.tag, generation: pkg.manifest.generation, dirName,
    downloadedParts, downloadedBytes, objectsWritten, objectsReusedFromCas, syncedScopes,
  };
}

async function readBoundedLocalFile(path: string, maxBytes: number, label: string): Promise<Uint8Array> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") throw new Error(`本地导入目录缺少必需文件：${label}`);
    throw err;
  }
  if (!info.isFile()) throw new Error(`本地导入路径不是普通文件：${label}`);
  if (info.size > maxBytes) throw new Error(`本地文件 ${label} 超过大小上限（${maxBytes} 字节）`);
  return new Uint8Array(await readFile(path));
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
  dlOpts: { fetcher?: typeof fetch; signal?: AbortSignal },
): Promise<{ bytes: Uint8Array; downloadedBytes: number }> {
  const downloadedBytes = await downloadArtworkAsset(url, destPath, maxBytes, dlOpts);
  return { bytes: new Uint8Array(await readFile(destPath)), downloadedBytes };
}

/**
 * Synchronize artwork metadata and subscribed asset scopes from GitHub Releases
 * into `<home>` with full CAS deduplication and atomic generation switching.
 */
export async function syncArtwork(home: string, options: SyncArtworkOptions = {}): Promise<SyncArtworkOutcome> {
  const repo = options.repo ?? DEFAULT_ARTWORK_REPO;
  await ensureArtworkStoreLayout(home, options.storyHome);
  if (options.pin && options.unpin) throw new Error("--pin 与 --unpin 不能同时使用");
  if (options.pin && !parseArtworkTag(options.pin)) throw new Error(`--pin 标签格式无效：${options.pin}`);
  if (options.envPin && !parseArtworkTag(options.envPin)) throw new Error(`EF_ARTWORK_PIN 标签格式无效：${options.envPin}`);

  const existingState = await readArtworkState(home);
  const persistedPin = options.unpin ? null : options.pin !== undefined ? options.pin : (existingState?.pin ?? null);
  const releaseMap = await discoverArtworkReleases(repo, options.releaseClient);
  const target = selectTargetArtworkRelease(releaseMap, options.envPin || persistedPin);
  if (!target) throw new Error(`发布仓 ${repo} 中尚未找到可用的图片正式发布版本`);

  const manifestAsset = target.assets.get(ARTWORK_FILES.manifest);
  const coverageAsset = target.assets.get(ARTWORK_FILES.coverage);
  const indexGzAsset = target.assets.get(ARTWORK_FILES.indexGzip);
  if (!manifestAsset || !coverageAsset || !indexGzAsset) {
    throw new Error(`发布 ${target.tag} 缺少清单、索引或覆盖统计元数据文件`);
  }

  return withTxDir(home, async (txDir) => {
    const dlOpts = { fetcher: options.releaseClient?.fetcher, signal: options.releaseClient?.signal };
    const mRes = await downloadToBytes(manifestAsset.url, join(txDir, ARTWORK_FILES.manifest), ARTWORK_MANIFEST_MAX_BYTES, dlOpts);
    const cRes = await downloadToBytes(coverageAsset.url, join(txDir, ARTWORK_FILES.coverage), ARTWORK_COVERAGE_MAX_BYTES, dlOpts);
    const iRes = await downloadToBytes(indexGzAsset.url, join(txDir, ARTWORK_FILES.indexGzip), ARTWORK_INDEX_GZIP_MAX_BYTES, dlOpts);
    const pkg = validateAndDecodePackage(mRes.bytes, cRes.bytes, iRes.bytes, target.tag);
    const pinUpdate: PinUpdate = options.unpin
      ? { kind: "set", value: null }
      : options.pin !== undefined ? { kind: "set", value: options.pin } : { kind: "keep" };

    return installVerifiedPackage(home, txDir, existingState, pkg, { source: "sync", options, pinUpdate }, async (part) => {
      const url = partDownloadUrl(repo, part, releaseMap, options.partUrlBase);
      const partPath = join(txDir, `part-${part.sha256}.zip`);
      try {
        const res = await downloadToBytes(url, partPath, part.bytes, dlOpts);
        return { zipBytes: res.bytes, downloadedBytes: res.downloadedBytes };
      } finally {
        await withFsRetry(() => rm(partPath, { force: true })).catch(() => undefined);
      }
    });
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
  await ensureArtworkStoreLayout(home, options.storyHome);
  if (options.envPin && !parseArtworkTag(options.envPin)) throw new Error(`EF_ARTWORK_PIN 标签格式无效：${options.envPin}`);
  const resolvedDir = resolve(localDir);
  const existingState = await readArtworkState(home);
  const [mBytes, cBytes, iGzBytes] = await Promise.all([
    readBoundedLocalFile(join(resolvedDir, ARTWORK_FILES.manifest), ARTWORK_MANIFEST_MAX_BYTES, ARTWORK_FILES.manifest),
    readBoundedLocalFile(join(resolvedDir, ARTWORK_FILES.coverage), ARTWORK_COVERAGE_MAX_BYTES, ARTWORK_FILES.coverage),
    readBoundedLocalFile(join(resolvedDir, ARTWORK_FILES.indexGzip), ARTWORK_INDEX_GZIP_MAX_BYTES, ARTWORK_FILES.indexGzip),
  ]);
  const pkg = validateAndDecodePackage(mBytes, cBytes, iGzBytes);
  const activePin = options.envPin || existingState?.pin || null;
  if (activePin && pkg.tag !== activePin) {
    throw new Error(`本地导入包标签 ${pkg.tag} 与锁定标签 ${activePin} 不一致，已拒绝导入`);
  }

  return withTxDir(home, (txDir) =>
    installVerifiedPackage(home, txDir, existingState, pkg, { source: "import", options, pinUpdate: { kind: "keep" } }, async (part) => {
      try {
        return { zipBytes: await readBoundedLocalFile(join(resolvedDir, part.asset), part.bytes, part.asset), downloadedBytes: 0 };
      } catch (err) {
        if (err instanceof Error && err.message.includes("缺少必需文件")) {
          throw new Error(`本地导入目录缺少依赖分片 ${part.asset}（来自发布 ${part.releaseTag}），且本地对象仓尚未包含所需对象`);
        }
        throw err;
      }
    }),
  );
}
