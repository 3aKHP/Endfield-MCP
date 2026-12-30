/**
 * Pure planning, metadata verification, subscription resolution, and verified
 * part staging helpers for `syncArtwork` and `importArtwork`.
 */
import { lstat, open, readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { partBucketKey } from "./constants.js";
import {
  ARTWORK_FILES,
  ARTWORK_INDEX_MAX_BYTES,
  ARTWORK_VARIANTS,
  artworkTag,
  compareArtworkResVersion,
  hasValidImageMagic,
  parseArtworkCoverage,
  parseArtworkIndex,
  parseArtworkManifest,
  parseArtworkTag,
  sha256Hex,
  sliceVerifiedMember,
  validateArtworkPackage,
  verifyStoreZip,
  type ArtworkIndex,
  type ArtworkManifest,
  type ArtworkPartRecord,
  type ArtworkVariantName,
} from "./contract.js";
import {
  assertSafeCasObjectPath,
  objectRelativeKey,
  stageCasObject,
  type ArtworkStoreState,
  type SyncedObjectDescriptor,
} from "./store.js";

export interface VerifiedPackage {
  tag: string;
  manifest: ArtworkManifest;
  index: ArtworkIndex;
  manifestBytes: Uint8Array;
  indexBytes: Uint8Array;
  coverageBytes: Uint8Array;
}

export interface MissingMember {
  sha256: string;
  mime: "image/webp" | "image/png";
  member: string;
  offset: number;
  bytes: number;
}

export interface ScopeRef {
  group: string;
  variant: ArtworkVariantName;
}

export interface ScopeStats {
  shas: Set<string>;
  totalBytes: number;
}

export interface SubscriptionPlan {
  groups: string[];
  includeOriginal: boolean;
  scopes: ScopeRef[];
}

export interface CasAcquisitionPlan {
  requiredObjects: Map<string, SyncedObjectDescriptor>;
  objectsToStage: Map<string, SyncedObjectDescriptor>;
  missingByPart: Map<string, Map<string, MissingMember>>;
  reusedKeys: Set<string>;
  scopeStats: Map<string, ScopeStats>;
}

function parseJsonStrict(bytes: Uint8Array, label: string): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Error(`${label} 不是合法的 JSON`);
  }
}

/** Compare two canonical `artwork-<res>-r<N>` tags by `(res, revision)`. */
export function compareArtworkTags(a: string, b: string): number | null {
  const pa = parseArtworkTag(a);
  const pb = parseArtworkTag(b);
  if (!pa || !pb) return null;
  const resCmp = compareArtworkResVersion(pa.res, pb.res);
  if (resCmp === null) return null;
  if (resCmp !== 0) return resCmp;
  return Math.sign(pa.revision - pb.revision);
}

/** Refuse accidental downgrades during unpinned syncs when `candidateTag < currentTag`. */
export function assertNotDowngrade(candidateTag: string, currentTag: string): void {
  const cmp = compareArtworkTags(candidateTag, currentTag);
  if (cmp !== null && cmp < 0) {
    throw new Error(
      `拒绝降级同步：当前已安装版本 ${currentTag} 高于发现的目标版本 ${candidateTag}（若需切换旧版本请显式使用 --pin ${candidateTag}）`,
    );
  }
}

/** Extract the canonical release tag prefix from `<tag>--<gen12>[-<rand>]`. */
export function extractTagFromDirName(dirName: string): string | null {
  const idx = dirName.indexOf("--");
  if (idx <= 0) return null;
  const candidate = dirName.slice(0, idx);
  return parseArtworkTag(candidate) ? candidate : null;
}

/** Validate mutual exclusion and format of `--pin`, `--unpin`, and `EF_ARTWORK_PIN`. */
export function validateSyncPinFlags(options: {
  pin?: string | null;
  unpin?: boolean;
  envPin?: string | null;
}): void {
  if (options.pin && options.unpin) throw new Error("--pin 与 --unpin 不能同时使用");
  if (options.pin && !parseArtworkTag(options.pin)) {
    throw new Error(`--pin 标签格式无效：${options.pin}`);
  }
  if (options.envPin && !parseArtworkTag(options.envPin)) {
    throw new Error(`EF_ARTWORK_PIN 标签格式无效：${options.envPin}`);
  }
  if (options.envPin && options.unpin) {
    throw new Error(
      `已通过 EF_ARTWORK_PIN 锁定发布标签（${options.envPin}），不能同时使用 --unpin，请先取消 EF_ARTWORK_PIN`,
    );
  }
  if (options.envPin && options.pin !== undefined && options.pin !== null) {
    throw new Error(
      `已通过 EF_ARTWORK_PIN 锁定发布标签（${options.envPin}），与 --pin ${options.pin} 冲突，请先取消 EF_ARTWORK_PIN 或移除 --pin`,
    );
  }
}

export class MissingLocalFileError extends Error {
  readonly code = "ENOENT";
  constructor(label: string) {
    super(`本地导入目录缺少必需文件：${label}`);
    this.name = "MissingLocalFileError";
  }
}

/**
 * Read a local file with non-symlink `lstat`, open-handle `fstat`, and hard
 * `maxBytes + 1` bounded read (matching `readBoundedCasFile`).
 */
export async function readBoundedLocalFile(
  path: string,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new MissingLocalFileError(label);
    }
    throw err;
  }
  if (info.isSymbolicLink()) {
    throw new Error(`本地导入路径不允许为符号链接：${label}`);
  }
  if (!info.isFile()) throw new Error(`本地导入路径不是普通文件：${label}`);
  if (info.size > maxBytes) throw new Error(`本地文件 ${label} 超过大小上限（${maxBytes} 字节）`);

  const fh = await open(path, "r");
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`本地导入路径不是普通文件：${label}`);
    if (st.size > maxBytes) throw new Error(`本地文件 ${label} 超过大小上限（${maxBytes} 字节）`);
    const buf = Buffer.allocUnsafe(st.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > maxBytes) {
        throw new Error(`本地文件 ${label} 超过大小上限（${maxBytes} 字节）`);
      }
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, offset);
  } finally {
    await fh.close();
  }
}

/** Validate manifest, coverage, and gzipped index bytes against contract §3–5. */
export function validateAndDecodePackage(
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

/** Resolve subscribed groups, original flag, and concrete `(group, variant)` scopes. */
export function resolveSubscriptions(
  existing: ArtworkStoreState | null,
  manifest: ArtworkManifest,
  options: { groups?: string[]; replaceGroups?: boolean; includeOriginal?: boolean },
): SubscriptionPlan {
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
  return {
    groups,
    includeOriginal,
    scopes: groups.flatMap((group) => variants.map((variant) => ({ group, variant }))),
  };
}

async function isValidCasObject(
  home: string,
  sha256: string,
  mime: "image/webp" | "image/png",
  bytes: number,
): Promise<boolean> {
  const objPath = await assertSafeCasObjectPath(home, sha256, mime);
  try {
    const data = new Uint8Array(await readFile(objPath));
    return data.length === bytes && hasValidImageMagic(data, mime) && sha256Hex(data) === sha256;
  } catch {
    return false;
  }
}

/**
 * Purely collect every unique CAS object descriptor and per-scope summary
 * required by `scopes` without touching disk, so callers can persist durable
 * `tx-intent.json` BEFORE inspecting reusable CAS objects or disk space.
 */
export function collectRequiredScopeObjects(
  index: ArtworkIndex,
  scopes: readonly ScopeRef[],
): {
  requiredObjects: Map<string, SyncedObjectDescriptor>;
  scopeStats: Map<string, ScopeStats>;
} {
  const scopeSet = new Set(scopes.map((s) => `${s.group}:${s.variant}`));
  const scopeStats = new Map<string, ScopeStats>(
    [...scopeSet].map((k) => [k, { shas: new Set(), totalBytes: 0 }]),
  );
  const requiredObjects = new Map<string, SyncedObjectDescriptor>();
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
      const casKey = objectRelativeKey(v.sha256, v.mime);
      if (!requiredObjects.has(casKey)) {
        requiredObjects.set(casKey, { sha256: v.sha256, mime: v.mime, bytes: v.bytes });
      }
    }
  }
  return { requiredObjects, scopeStats };
}

/**
 * Inspect local CAS for every object required by `scopes` and bucket missing
 * or corrupted members by `(group, variant, partSha256)` via `partBucketKey`.
 */
export async function planCasAcquisition(
  home: string,
  index: ArtworkIndex,
  scopes: readonly ScopeRef[],
): Promise<CasAcquisitionPlan> {
  const scopeSet = new Set(scopes.map((s) => `${s.group}:${s.variant}`));
  const { requiredObjects, scopeStats } = collectRequiredScopeObjects(index, scopes);
  const casValidCache = new Map<string, boolean>();
  const objectsToStage = new Map<string, SyncedObjectDescriptor>();
  const reusedKeys = new Set<string>();
  const missingByPart = new Map<string, Map<string, MissingMember>>();

  for (const art of index.artworks) {
    for (const variantName of ARTWORK_VARIANTS) {
      const scopeKey = `${art.group}:${variantName}`;
      if (!scopeSet.has(scopeKey)) continue;
      const v = art.variants[variantName];
      const casKey = objectRelativeKey(v.sha256, v.mime);
      let valid = casValidCache.get(casKey);
      if (valid === undefined) {
        valid = await isValidCasObject(home, v.sha256, v.mime, v.bytes);
        casValidCache.set(casKey, valid);
      }
      if (valid) {
        reusedKeys.add(casKey);
      } else {
        if (!objectsToStage.has(casKey)) {
          objectsToStage.set(casKey, { sha256: v.sha256, mime: v.mime, bytes: v.bytes });
        }
        const bucketKey = partBucketKey(art.group, variantName, v.partSha256);
        const partMap = missingByPart.get(bucketKey) ?? new Map<string, MissingMember>();
        missingByPart.set(bucketKey, partMap);
        if (!partMap.has(v.member)) {
          partMap.set(v.member, { sha256: v.sha256, mime: v.mime, member: v.member, offset: v.offset, bytes: v.bytes });
        }
      }
    }
  }
  return { requiredObjects, objectsToStage, missingByPart, reusedKeys, scopeStats };
}

/**
 * Verify a downloaded/local part ZIP and extract active required members into
 * `stagedDir` (outside `.lock`), checking part SHA-256, ZIP structure, member
 * offset/length/SHA-256/MIME alignment, image magic, and CRC-32.
 */
export async function extractVerifiedPartMembers(
  stagedDir: string,
  part: ArtworkPartRecord,
  zipBytes: Uint8Array,
  members: ReadonlyMap<string, MissingMember>,
): Promise<number> {
  if (zipBytes.length !== part.bytes || sha256Hex(zipBytes) !== part.sha256) {
    throw new Error(`分片 ${part.asset} 体积或 SHA-256 校验失败`);
  }
  const entries = verifyStoreZip(zipBytes, { verifyPayloads: false });
  if (entries.length !== part.members) {
    throw new Error(`分片 ${part.asset} 成员总数不匹配（期望 ${part.members}，实际 ${entries.length}）`);
  }
  const byMember = new Map(entries.map((e) => [e.member, e]));
  let stagedCount = 0;
  for (const m of members.values()) {
    const entry = byMember.get(m.member);
    if (
      !entry ||
      entry.offset !== m.offset ||
      entry.bytes !== m.bytes ||
      entry.sha256 !== m.sha256 ||
      entry.mime !== m.mime
    ) {
      throw new Error(`分片 ${part.asset} 成员 ${m.member} 定位信息与索引不一致`);
    }
    const payload = sliceVerifiedMember(zipBytes, m.member, m.offset, m.bytes, entry.crc32);
    await stageCasObject(stagedDir, m.sha256, m.mime, payload);
    stagedCount++;
  }
  return stagedCount;
}
