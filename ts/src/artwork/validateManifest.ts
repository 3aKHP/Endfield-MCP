/** Strict parser for `artwork.manifest.json` (`efdp-artwork/v1` §4). */
import { READING_SCHEMA, SUPPORTED_RULES } from "../reading/contract.js";
import {
  ARTWORK_COVERAGE_MAX_BYTES,
  ARTWORK_GROUP_PATTERN,
  ARTWORK_INDEX_GROUP_ID_PATTERN,
  ARTWORK_INDEX_GZIP_MAX_BYTES,
  ARTWORK_INDEX_MAX_BYTES,
  ARTWORK_MATCHED_INDEX_GROUPS,
  ARTWORK_PART_ASSET_PATTERN,
  ARTWORK_PART_MAX_BYTES,
  ARTWORK_PART_MAX_MEMBERS,
  ARTWORK_PUBLISH_KINDS,
  ARTWORK_REGION,
  ARTWORK_SCHEMA,
  ARTWORK_VARIANTS,
  ARTWORK_VERSION_KEYS,
  ArtworkContractError,
  SUPPORTED_ARTWORK_RULES,
  artworkTag,
  deriveBuildFingerprint,
  parseArtworkTag,
  partBucketKey,
  type ArtworkEligibilityMeta,
  type ArtworkEncoderMeta,
  type ArtworkManifest,
  type ArtworkPartRecord,
  type ArtworkPublishKind,
  type ArtworkReadingPairing,
  type ArtworkVariantName,
  type ArtworkVersions,
} from "./contract.js";
import {
  COMMIT40,
  HEX64,
  asRecord,
  boolField,
  field,
  hex64,
  intRange,
  nonEmptyString,
  parseHexMap,
} from "./parseHelpers.js";

function parseReadingPairing(
  raw: unknown,
  inputIndexes: Record<string, string>,
): ArtworkReadingPairing {
  const rec = asRecord(raw, "manifest.readingPairing");
  const readingSchema = nonEmptyString(rec, "readingSchema", "manifest.readingPairing");
  if (readingSchema !== READING_SCHEMA) {
    throw new ArtworkContractError(
      `不支持的配对文本快照协议：${readingSchema}（预期 ${READING_SCHEMA}）`,
    );
  }
  const readingRules = intRange(rec, "readingRules", "manifest.readingPairing", 1);
  if (!SUPPORTED_RULES.includes(readingRules)) {
    throw new ArtworkContractError(
      `不支持的配对文本快照规则版本：${readingRules}`,
    );
  }
  const rawSnap = field(rec, "readingSnapshot", "manifest.readingPairing");
  if (rawSnap !== null && (typeof rawSnap !== "string" || !HEX64.test(rawSnap))) {
    throw new ArtworkContractError("manifest.readingPairing.readingSnapshot 格式无效");
  }
  const rawGroups = field(rec, "matchedIndexGroups", "manifest.readingPairing");
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    throw new ArtworkContractError("manifest.readingPairing.matchedIndexGroups 必须是非空数组");
  }
  const seen = new Set<string>();
  const matchedIndexGroups: string[] = [];
  for (const g of rawGroups) {
    if (typeof g !== "string" || !ARTWORK_INDEX_GROUP_ID_PATTERN.test(g) || seen.has(g)) {
      throw new ArtworkContractError(
        "manifest.readingPairing.matchedIndexGroups 包含非法或重复的 8 位十六进制分组 ID",
      );
    }
    seen.add(g);
    matchedIndexGroups.push(g);
  }
  for (const requiredGroup of ARTWORK_MATCHED_INDEX_GROUPS) {
    if (!seen.has(requiredGroup)) {
      throw new ArtworkContractError(
        `manifest.readingPairing.matchedIndexGroups 缺少必需的比对分组 ${requiredGroup}`,
      );
    }
  }
  const indexDigests = parseHexMap(
    field(rec, "indexDigests", "manifest.readingPairing"),
    "manifest.readingPairing.indexDigests",
    true,
  );
  if (Object.keys(indexDigests).length !== matchedIndexGroups.length) {
    throw new ArtworkContractError("readingPairing.indexDigests 键集合与 matchedIndexGroups 不一致");
  }
  for (const g of matchedIndexGroups) {
    if (!Object.hasOwn(inputIndexes, g) || !Object.hasOwn(indexDigests, g)) {
      throw new ArtworkContractError(`readingPairing 缺少比对分组 ${g}`);
    }
    if (indexDigests[g] !== inputIndexes[g]) {
      throw new ArtworkContractError(`readingPairing.indexDigests.${g} 与 inputs.indexes 不一致`);
    }
  }
  return {
    readingSchema,
    readingRules,
    readingSnapshot: rawSnap as string | null,
    matchedIndexGroups,
    indexDigests,
  };
}

function parseEncoder(raw: unknown): ArtworkEncoderMeta {
  const rec = asRecord(raw, "manifest.encoder");
  const colorSpace = nonEmptyString(rec, "colorSpace", "manifest.encoder");
  if (colorSpace !== "sRGB") {
    throw new ArtworkContractError(`不支持的色彩空间 ${colorSpace}`);
  }
  const stripMetadata = boolField(rec, "stripMetadata", "manifest.encoder");
  if (!stripMetadata) {
    throw new ArtworkContractError("manifest.encoder.stripMetadata 必须为 true");
  }
  const variantsRaw = asRecord(
    field(rec, "variants", "manifest.encoder"),
    "manifest.encoder.variants",
  );
  const parseWebp = (name: "preview" | "large") => {
    const label = `manifest.encoder.variants.${name}`;
    const v = asRecord(field(variantsRaw, name, "manifest.encoder.variants"), label);
    if (field(v, "format", label) !== "webp") {
      throw new ArtworkContractError(`${label}.format 必须为 "webp"`);
    }
    return {
      maxEdge: intRange(v, "maxEdge", label, 1, 16384),
      format: "webp" as const,
      quality: intRange(v, "quality", label, 1, 100),
      method: intRange(v, "method", label, 0, 6),
      alphaQuality: intRange(v, "alphaQuality", label, 0, 100),
    };
  };
  const origLabel = "manifest.encoder.variants.original";
  const origRaw = asRecord(field(variantsRaw, "original", "manifest.encoder.variants"), origLabel);
  if (field(origRaw, "maxEdge", origLabel) !== null) {
    throw new ArtworkContractError(`${origLabel}.maxEdge 必须为 null`);
  }
  if (field(origRaw, "format", origLabel) !== "png") {
    throw new ArtworkContractError(`${origLabel}.format 必须为 "png"`);
  }
  if (field(origRaw, "optimize", origLabel) !== false) {
    throw new ArtworkContractError(`${origLabel}.optimize 必须为 false`);
  }
  return {
    adapter: nonEmptyString(rec, "adapter", "manifest.encoder"),
    runtime: nonEmptyString(rec, "runtime", "manifest.encoder"),
    unitypy: nonEmptyString(rec, "unitypy", "manifest.encoder"),
    texture2ddecoder: nonEmptyString(rec, "texture2ddecoder", "manifest.encoder"),
    pillow: nonEmptyString(rec, "pillow", "manifest.encoder"),
    libwebp: nonEmptyString(rec, "libwebp", "manifest.encoder"),
    colorSpace: "sRGB",
    stripMetadata: true,
    resample: nonEmptyString(rec, "resample", "manifest.encoder"),
    rounding: nonEmptyString(rec, "rounding", "manifest.encoder"),
    variants: {
      preview: parseWebp("preview"),
      large: parseWebp("large"),
      original: {
        maxEdge: null,
        format: "png",
        compressLevel: intRange(origRaw, "compressLevel", origLabel, 0, 9),
        optimize: false,
      },
    },
  };
}

function parsePartRecord(
  raw: unknown,
  idx: number,
  allowedGroups: ReadonlySet<string>,
): ArtworkPartRecord {
  const label = `manifest.parts[${idx}]`;
  const rec = asRecord(raw, label);
  const sha256 = hex64(rec, "sha256", label);
  const releaseTag = nonEmptyString(rec, "releaseTag", label);
  if (!parseArtworkTag(releaseTag)) {
    throw new ArtworkContractError(`${label}.releaseTag 非合法图片发布标签：${releaseTag}`);
  }
  const asset = nonEmptyString(rec, "asset", label);
  const group = nonEmptyString(rec, "group", label);
  if (!ARTWORK_GROUP_PATTERN.test(group) || !allowedGroups.has(group)) {
    throw new ArtworkContractError(`${label}.group 未在 manifest.groups 中声明：${group}`);
  }
  const variant = nonEmptyString(rec, "variant", label) as ArtworkVariantName;
  if (!(ARTWORK_VARIANTS as readonly string[]).includes(variant)) {
    throw new ArtworkContractError(`${label}.variant 非法：${variant}`);
  }
  const assetMatch = ARTWORK_PART_ASSET_PATTERN.exec(asset);
  if (!assetMatch) {
    throw new ArtworkContractError(`${label}.asset 文件名不符合分片命名规范：${asset}`);
  }
  if (assetMatch[1] !== group || assetMatch[2] !== variant || !sha256.startsWith(assetMatch[3])) {
    throw new ArtworkContractError(`${label}.asset 与 group/variant/sha256 不一致`);
  }
  const bytes = intRange(rec, "bytes", label, 1, ARTWORK_PART_MAX_BYTES);
  const members = intRange(rec, "members", label, 1, ARTWORK_PART_MAX_MEMBERS);
  const liveMembers = intRange(rec, "liveMembers", label, 1, members);
  return { sha256, releaseTag, asset, bytes, group, variant, members, liveMembers };
}

/** Validate `artwork.manifest.json`. Throws `ArtworkContractError` on any violation. */
export function parseArtworkManifest(input: unknown): ArtworkManifest {
  const rec = asRecord(input, "manifest");
  if (rec.schema !== ARTWORK_SCHEMA) {
    throw new ArtworkContractError(`不支持的图片清单协议：${String(rec.schema)}`);
  }
  const rules = intRange(rec, "rules", "manifest", 1);
  if (!SUPPORTED_ARTWORK_RULES.includes(rules)) {
    throw new ArtworkContractError(`不支持的图片提取规则版本：${rules}`);
  }
  const region = nonEmptyString(rec, "region", "manifest");
  if (region !== ARTWORK_REGION) {
    throw new ArtworkContractError(`不支持的区服：${region}`);
  }
  const publishKind = nonEmptyString(rec, "publishKind", "manifest") as ArtworkPublishKind;
  if (!(ARTWORK_PUBLISH_KINDS as readonly string[]).includes(publishKind)) {
    throw new ArtworkContractError(`不支持的发布类型：${publishKind}`);
  }
  const rawVersions = asRecord(field(rec, "versions", "manifest"), "manifest.versions");
  const versions = Object.fromEntries(
    ARTWORK_VERSION_KEYS.map((k) => [k, nonEmptyString(rawVersions, k, "manifest.versions")]),
  ) as ArtworkVersions;
  const revision = intRange(rec, "revision", "manifest", 1);
  artworkTag(versions.res, revision);

  const generation = hex64(rec, "generation", "manifest");
  const buildFingerprint = hex64(rec, "buildFingerprint", "manifest");

  const rawInputs = asRecord(field(rec, "inputs", "manifest"), "manifest.inputs");
  const selected = hex64(rawInputs, "selected", "manifest.inputs");
  const indexes = parseHexMap(
    field(rawInputs, "indexes", "manifest.inputs"),
    "manifest.inputs.indexes",
    true,
  );

  const readingPairing = parseReadingPairing(field(rec, "readingPairing", "manifest"), indexes);

  const rawElig = asRecord(field(rec, "eligibility", "manifest"), "manifest.eligibility");
  const eligibility: ArtworkEligibilityMeta = {
    rulesVersion: intRange(rawElig, "rulesVersion", "manifest.eligibility", 1),
    allowlistSha256: hex64(rawElig, "allowlistSha256", "manifest.eligibility"),
  };

  const encoder = parseEncoder(field(rec, "encoder", "manifest"));

  const expectedBuildFp = deriveBuildFingerprint({
    rules,
    region,
    selected,
    eligibility,
    encoder,
  });
  if (expectedBuildFp !== buildFingerprint) {
    throw new ArtworkContractError("图片清单 buildFingerprint 与重算结果不一致");
  }

  const rawProducer = asRecord(field(rec, "producer", "manifest"), "manifest.producer");
  const commit = field(rawProducer, "commit", "manifest.producer");
  if (commit !== null && (typeof commit !== "string" || !COMMIT40.test(commit))) {
    throw new ArtworkContractError("manifest.producer.commit 必须是 40 位提交哈希或 null");
  }

  const rawGroups = field(rec, "groups", "manifest");
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    throw new ArtworkContractError("manifest.groups 必须是非空数组");
  }
  const groups: string[] = [];
  const groupSet = new Set<string>();
  for (const g of rawGroups) {
    if (typeof g !== "string" || !ARTWORK_GROUP_PATTERN.test(g) || groupSet.has(g)) {
      throw new ArtworkContractError(`manifest.groups 包含非法或重复分组：${String(g)}`);
    }
    groupSet.add(g);
    groups.push(g);
  }

  const rawIndex = asRecord(field(rec, "index", "manifest"), "manifest.index");
  const index = {
    bytes: intRange(rawIndex, "bytes", "manifest.index", 1, ARTWORK_INDEX_MAX_BYTES),
    sha256: hex64(rawIndex, "sha256", "manifest.index"),
    gzipBytes: intRange(rawIndex, "gzipBytes", "manifest.index", 1, ARTWORK_INDEX_GZIP_MAX_BYTES),
    gzipSha256: hex64(rawIndex, "gzipSha256", "manifest.index"),
  };

  const rawCoverage = asRecord(field(rec, "coverage", "manifest"), "manifest.coverage");
  const coverage = {
    bytes: intRange(rawCoverage, "bytes", "manifest.coverage", 1, ARTWORK_COVERAGE_MAX_BYTES),
    sha256: hex64(rawCoverage, "sha256", "manifest.coverage"),
  };

  const rawParts = field(rec, "parts", "manifest");
  if (!Array.isArray(rawParts) || rawParts.length === 0) {
    throw new ArtworkContractError("manifest.parts 必须是非空数组");
  }
  const parts: ArtworkPartRecord[] = [];
  const partBucketSet = new Set<string>();
  const tagAssetSet = new Set<string>();
  for (let i = 0; i < rawParts.length; i++) {
    const part = parsePartRecord(rawParts[i], i, groupSet);
    const bucketKey = partBucketKey(part.group, part.variant, part.sha256);
    if (partBucketSet.has(bucketKey)) {
      throw new ArtworkContractError(`manifest.parts 存在重复分片桶：${bucketKey}`);
    }
    const tagAssetKey = `${part.releaseTag}/${part.asset}`;
    if (tagAssetSet.has(tagAssetKey)) {
      throw new ArtworkContractError(`同一发布内存在重复分片资产名：${tagAssetKey}`);
    }
    partBucketSet.add(bucketKey);
    tagAssetSet.add(tagAssetKey);
    parts.push(part);
  }

  return {
    schema: ARTWORK_SCHEMA,
    rules,
    region,
    publishKind,
    versions,
    revision,
    generation,
    buildFingerprint,
    inputs: { selected, indexes },
    readingPairing,
    eligibility,
    encoder,
    producer: {
      name: nonEmptyString(rawProducer, "name", "manifest.producer"),
      version: nonEmptyString(rawProducer, "version", "manifest.producer"),
      commit: commit as string | null,
    },
    groups,
    index,
    coverage,
    parts,
  };
}
