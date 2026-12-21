/** Strict parsers for `artwork.index.json` and `artwork.coverage.json` (`efdp-artwork/v1` §5, §7). */
import {
  ARTWORK_GROUP_PATTERN,
  ARTWORK_PART_MAX_BYTES,
  ARTWORK_REGION,
  ARTWORK_SCHEMA,
  ArtworkContractError,
  SUPPORTED_ARTWORK_RULES,
  ZIP_LOCAL_HEADER_FIXED_BYTES,
  compareCodeUnits,
  deriveGeneration,
  memberPathFor,
  parseArtworkTag,
  type ArtworkCoverage,
  type ArtworkEntry,
  type ArtworkIndex,
  type ArtworkReference,
  type ArtworkSequenceMeta,
  type ArtworkSourceMeta,
  type ArtworkSubject,
  type ArtworkVariantEntry,
  type ArtworkVariantName,
} from "./contract.js";
import {
  HEX64,
  MD5_HEX,
  asRecord,
  assertAllowedKeys,
  assertSafeObjectKey,
  boolField,
  field,
  hex64,
  intRange,
  nonEmptyString,
} from "./parseHelpers.js";

function parseReference(raw: unknown, label: string): ArtworkReference {
  const rec = asRecord(raw, label);
  const scheme = nonEmptyString(rec, "scheme", label);
  if (scheme === "character_id") {
    const kind = nonEmptyString(rec, "kind", label);
    if (kind !== "portrait" && kind !== "potential") {
      throw new ArtworkContractError(`${label}.kind 必须为 "portrait" 或 "potential"`);
    }
    return { scheme: "character_id", charId: nonEmptyString(rec, "charId", label), kind };
  }
  if (scheme === "sns_node") {
    return {
      scheme: "sns_node",
      scene: nonEmptyString(rec, "scene", label),
      at: nonEmptyString(rec, "at", label),
      refIndex: intRange(rec, "refIndex", label, 0),
      rawRef: nonEmptyString(rec, "rawRef", label),
    };
  }
  if (scheme === "reading_tag") {
    return {
      scheme: "reading_tag",
      richContentId: nonEmptyString(rec, "richContentId", label),
      segIndex: intRange(rec, "segIndex", label, 0),
      textKey: nonEmptyString(rec, "textKey", label),
      rawTag: nonEmptyString(rec, "rawTag", label),
    };
  }
  throw new ArtworkContractError(`${label}.scheme 不受支持：${scheme}`);
}

function parseVariantEntry(
  raw: unknown,
  variantName: ArtworkVariantName,
  label: string,
): ArtworkVariantEntry {
  const rec = asRecord(raw, label);
  const expectedMime = variantName === "original" ? "image/png" : "image/webp";
  const mime = nonEmptyString(rec, "mime", label);
  if (mime !== expectedMime) {
    throw new ArtworkContractError(`${label}.mime 必须为 ${expectedMime}`);
  }
  const sha256 = hex64(rec, "sha256", label);
  const member = nonEmptyString(rec, "member", label);
  const expectedMember = memberPathFor(sha256, expectedMime);
  if (member !== expectedMember) {
    throw new ArtworkContractError(`${label}.member 与摘要路径规范不一致`);
  }
  const minOffset = ZIP_LOCAL_HEADER_FIXED_BYTES + member.length;
  return {
    mime: expectedMime,
    width: intRange(rec, "width", label, 1, 32768),
    height: intRange(rec, "height", label, 1, 32768),
    bytes: intRange(rec, "bytes", label, 1, ARTWORK_PART_MAX_BYTES),
    sha256,
    hasAlpha: boolField(rec, "hasAlpha", label),
    partSha256: hex64(rec, "partSha256", label),
    member,
    offset: intRange(rec, "offset", label, minOffset, ARTWORK_PART_MAX_BYTES),
  };
}

/** Validate `artwork.index.json` including strict `id` ordering and `generation` recomputation. */
export function parseArtworkIndex(input: unknown): ArtworkIndex {
  const rec = asRecord(input, "index");
  if (rec.schema !== ARTWORK_SCHEMA) {
    throw new ArtworkContractError(`不支持的图片索引协议：${String(rec.schema)}`);
  }
  const rules = intRange(rec, "rules", "index", 1);
  if (!SUPPORTED_ARTWORK_RULES.includes(rules)) {
    throw new ArtworkContractError(`不支持的图片索引规则版本：${rules}`);
  }
  const region = nonEmptyString(rec, "region", "index");
  if (region !== ARTWORK_REGION) {
    throw new ArtworkContractError(`不支持的图片索引区服：${region}`);
  }
  const generation = hex64(rec, "generation", "index");

  const rawArtworks = field(rec, "artworks", "index");
  if (!Array.isArray(rawArtworks) || rawArtworks.length === 0) {
    throw new ArtworkContractError("index.artworks 必须是非空数组");
  }

  const artworks: ArtworkEntry[] = [];
  for (let i = 0; i < rawArtworks.length; i++) {
    const label = `index.artworks[${i}]`;
    const item = asRecord(rawArtworks[i], label);
    const id = nonEmptyString(item, "id", label);
    if (i > 0) {
      const cmp = compareCodeUnits(artworks[i - 1].id, id);
      if (cmp === 0) throw new ArtworkContractError(`图片索引存在重复作品 ID：${id}`);
      if (cmp > 0) throw new ArtworkContractError(`图片索引未按作品 ID 升序排列：${id}`);
    }
    const group = nonEmptyString(item, "group", label);
    if (!ARTWORK_GROUP_PATTERN.test(group)) {
      throw new ArtworkContractError(`${label}.group 非法：${group}`);
    }
    const kind = nonEmptyString(item, "kind", label);
    const title = nonEmptyString(item, "title", label);

    const rawSubject = field(item, "subject", label);
    let subject: ArtworkSubject | null = null;
    if (rawSubject !== null) {
      const s = asRecord(rawSubject, `${label}.subject`);
      subject = {};
      if (s.charId !== undefined) {
        subject.charId = nonEmptyString(s, "charId", `${label}.subject`);
      }
      if (s.names !== undefined) {
        const namesRec = asRecord(s.names, `${label}.subject.names`);
        const names: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const [lang, val] of Object.entries(namesRec)) {
          assertSafeObjectKey(lang, `${label}.subject.names`);
          if (typeof val !== "string" || val.length === 0) {
            throw new ArtworkContractError(`${label}.subject.names.${lang} 必须是非空字符串`);
          }
          names[lang] = val;
        }
        subject.names = names;
      }
    }

    const rawVariantHint = field(item, "variantHint", label);
    if (rawVariantHint !== null && rawVariantHint !== "m" && rawVariantHint !== "f") {
      throw new ArtworkContractError(`${label}.variantHint 必须为 "m"、"f" 或 null`);
    }

    const rawSeq = field(item, "sequence", label);
    let sequence: ArtworkSequenceMeta | null = null;
    if (rawSeq !== null) {
      const sq = asRecord(rawSeq, `${label}.sequence`);
      const frameCount = intRange(sq, "frameCount", `${label}.sequence`, 1);
      sequence = {
        frameCount,
        frameRate: intRange(sq, "frameRate", `${label}.sequence`, 1),
        representativeFrame: intRange(sq, "representativeFrame", `${label}.sequence`, 1, frameCount),
        verifiedFrames: intRange(sq, "verifiedFrames", `${label}.sequence`, 1, frameCount),
      };
    }

    const rawRefs = field(item, "references", label);
    if (!Array.isArray(rawRefs)) {
      throw new ArtworkContractError(`${label}.references 必须是数组`);
    }
    const references = rawRefs.map((r, rIdx) => parseReference(r, `${label}.references[${rIdx}]`));
    if ((group === "sns" || group === "reading" || group === "character") && references.length === 0) {
      throw new ArtworkContractError(`${label}.references 在分组 ${group} 下不能为空`);
    }

    const rawSource = asRecord(field(item, "source", label), `${label}.source`);
    const sourceAssetMd5 = nonEmptyString(rawSource, "sourceAssetMd5", `${label}.source`);
    if (!MD5_HEX.test(sourceAssetMd5)) {
      throw new ArtworkContractError(`${label}.source.sourceAssetMd5 必须是 32 位 MD5`);
    }
    const source: ArtworkSourceMeta = {
      assetPath: nonEmptyString(rawSource, "assetPath", `${label}.source`),
      sourceAssetMd5,
      width: intRange(rawSource, "width", `${label}.source`, 1, 32768),
      height: intRange(rawSource, "height", `${label}.source`, 1, 32768),
      hasAlpha: boolField(rawSource, "hasAlpha", `${label}.source`),
      textureFormat: nonEmptyString(rawSource, "textureFormat", `${label}.source`),
    };

    const rawVariants = asRecord(field(item, "variants", label), `${label}.variants`);
    const variants = {
      preview: parseVariantEntry(
        field(rawVariants, "preview", `${label}.variants`),
        "preview",
        `${label}.variants.preview`,
      ),
      large: parseVariantEntry(
        field(rawVariants, "large", `${label}.variants`),
        "large",
        `${label}.variants.large`,
      ),
      original: parseVariantEntry(
        field(rawVariants, "original", `${label}.variants`),
        "original",
        `${label}.variants.original`,
      ),
    };

    artworks.push({
      id,
      group,
      kind,
      title,
      subject,
      variantHint: rawVariantHint as "m" | "f" | null,
      sequence,
      references,
      source,
      variants,
    });
  }

  const expectedGen = deriveGeneration({ rules, region, artworks });
  if (expectedGen !== generation) {
    throw new ArtworkContractError("图片索引 generation 与重算结果不一致");
  }

  return { schema: ARTWORK_SCHEMA, rules, region, generation, artworks };
}

/** Validate `artwork.coverage.json`. */
export function parseArtworkCoverage(input: unknown): ArtworkCoverage {
  const rec = asRecord(input, "coverage");
  assertAllowedKeys(
    rec,
    ["schema", "rules", "region", "generation", "selected", "totals", "groups", "diff", "skippedSummary", "sizeStats"],
    "coverage",
  );
  if (rec.schema !== ARTWORK_SCHEMA) {
    throw new ArtworkContractError(`不支持的图片覆盖统计协议：${String(rec.schema)}`);
  }
  const rules = intRange(rec, "rules", "coverage", 1);
  if (!SUPPORTED_ARTWORK_RULES.includes(rules)) {
    throw new ArtworkContractError(`不支持的图片覆盖统计规则版本：${rules}`);
  }
  const region = nonEmptyString(rec, "region", "coverage");
  if (region !== ARTWORK_REGION) {
    throw new ArtworkContractError(`不支持的图片覆盖统计区服：${region}`);
  }
  const generation = hex64(rec, "generation", "coverage");
  const selected = hex64(rec, "selected", "coverage");

  const totalsRec = asRecord(field(rec, "totals", "coverage"), "coverage.totals");
  assertAllowedKeys(totalsRec, ["artworks", "references", "uniqueObjects", "parts", "reusedParts", "newParts"], "coverage.totals");
  const uoRec = asRecord(
    field(totalsRec, "uniqueObjects", "coverage.totals"),
    "coverage.totals.uniqueObjects",
  );
  assertAllowedKeys(uoRec, ["preview", "large", "original"], "coverage.totals.uniqueObjects");
  const groupsRec = asRecord(field(rec, "groups", "coverage"), "coverage.groups");
  assertAllowedKeys(groupsRec, ["character", "sns", "reading"], "coverage.groups");
  const charRec = asRecord(
    field(groupsRec, "character", "coverage.groups"),
    "coverage.groups.character",
  );
  assertAllowedKeys(charRec, ["expectedEligible", "located", "decoded", "artworks", "byKind"], "coverage.groups.character");
  const byKindRec = asRecord(
    field(charRec, "byKind", "coverage.groups.character"),
    "coverage.groups.character.byKind",
  );
  assertAllowedKeys(byKindRec, ["portrait", "potential"], "coverage.groups.character.byKind");
  const snsRec = asRecord(field(groupsRec, "sns", "coverage.groups"), "coverage.groups.sns");
  assertAllowedKeys(snsRec, ["expectedRefs", "boundRefs", "unboundTextRefs", "orphanAssetsExcluded", "artworks"], "coverage.groups.sns");
  const readRec = asRecord(
    field(groupsRec, "reading", "coverage.groups"),
    "coverage.groups.reading",
  );
  assertAllowedKeys(readRec, ["expectedTags", "boundTags", "expandedCandidates", "artworks", "sequences", "sequencesFullyVerified"], "coverage.groups.reading");
  const diffRec = asRecord(field(rec, "diff", "coverage"), "coverage.diff");
  assertAllowedKeys(diffRec, ["baselineTag", "baselineManifestSha256", "addedIds", "removedIds", "changedObjectIds", "changedBindingIds"], "coverage.diff");
  const skipRec = asRecord(field(rec, "skippedSummary", "coverage"), "coverage.skippedSummary");
  assertAllowedKeys(skipRec, ["preloadExcluded", "unknownEligibility", "lockedEncryptedReleased", "decodeErrors"], "coverage.skippedSummary");
  const sizeRec = asRecord(field(rec, "sizeStats", "coverage"), "coverage.sizeStats");
  assertAllowedKeys(sizeRec, ["large", "original"], "coverage.sizeStats");
  const largeSizeRec = asRecord(
    field(sizeRec, "large", "coverage.sizeStats"),
    "coverage.sizeStats.large",
  );
  assertAllowedKeys(largeSizeRec, ["p50Bytes", "p95Bytes", "p99Bytes", "maxBytes", "over700KB", "over3500KB"], "coverage.sizeStats.large");
  const origSizeRec = asRecord(
    field(sizeRec, "original", "coverage.sizeStats"),
    "coverage.sizeStats.original",
  );
  assertAllowedKeys(origSizeRec, ["p50Bytes", "maxBytes", "over3500KB"], "coverage.sizeStats.original");

  const baselineTag = field(diffRec, "baselineTag", "coverage.diff");
  if (baselineTag !== null && (typeof baselineTag !== "string" || !parseArtworkTag(baselineTag))) {
    throw new ArtworkContractError("coverage.diff.baselineTag 必须是 null 或合法图片标签");
  }
  const baselineManifestSha256 = field(diffRec, "baselineManifestSha256", "coverage.diff");
  if (
    baselineManifestSha256 !== null &&
    (typeof baselineManifestSha256 !== "string" || !HEX64.test(baselineManifestSha256))
  ) {
    throw new ArtworkContractError("coverage.diff.baselineManifestSha256 格式无效");
  }

  const expectedEligible = intRange(charRec, "expectedEligible", "coverage.groups.character", 0);
  const located = intRange(charRec, "located", "coverage.groups.character", 0, expectedEligible);
  const decoded = intRange(charRec, "decoded", "coverage.groups.character", 0, located);
  const sequences = intRange(readRec, "sequences", "coverage.groups.reading", 0);
  const sequencesFullyVerified = intRange(
    readRec,
    "sequencesFullyVerified",
    "coverage.groups.reading",
    0,
    sequences,
  );

  return {
    schema: ARTWORK_SCHEMA,
    rules,
    region,
    generation,
    selected,
    totals: {
      artworks: intRange(totalsRec, "artworks", "coverage.totals", 0),
      references: intRange(totalsRec, "references", "coverage.totals", 0),
      uniqueObjects: {
        preview: intRange(uoRec, "preview", "coverage.totals.uniqueObjects", 0),
        large: intRange(uoRec, "large", "coverage.totals.uniqueObjects", 0),
        original: intRange(uoRec, "original", "coverage.totals.uniqueObjects", 0),
      },
      parts: intRange(totalsRec, "parts", "coverage.totals", 0),
      reusedParts: intRange(totalsRec, "reusedParts", "coverage.totals", 0),
      newParts: intRange(totalsRec, "newParts", "coverage.totals", 0),
    },
    groups: {
      character: {
        expectedEligible,
        located,
        decoded,
        artworks: intRange(charRec, "artworks", "coverage.groups.character", 0),
        byKind: {
          portrait: intRange(byKindRec, "portrait", "coverage.groups.character.byKind", 0),
          potential: intRange(byKindRec, "potential", "coverage.groups.character.byKind", 0),
        },
      },
      sns: {
        expectedRefs: intRange(snsRec, "expectedRefs", "coverage.groups.sns", 0),
        boundRefs: intRange(snsRec, "boundRefs", "coverage.groups.sns", 0),
        unboundTextRefs: intRange(snsRec, "unboundTextRefs", "coverage.groups.sns", 0),
        orphanAssetsExcluded: intRange(snsRec, "orphanAssetsExcluded", "coverage.groups.sns", 0),
        artworks: intRange(snsRec, "artworks", "coverage.groups.sns", 0),
      },
      reading: {
        expectedTags: intRange(readRec, "expectedTags", "coverage.groups.reading", 0),
        boundTags: intRange(readRec, "boundTags", "coverage.groups.reading", 0),
        expandedCandidates: intRange(readRec, "expandedCandidates", "coverage.groups.reading", 0),
        artworks: intRange(readRec, "artworks", "coverage.groups.reading", 0),
        sequences,
        sequencesFullyVerified,
      },
    },
    diff: {
      baselineTag: baselineTag as string | null,
      baselineManifestSha256: baselineManifestSha256 as string | null,
      addedIds: intRange(diffRec, "addedIds", "coverage.diff", 0),
      removedIds: intRange(diffRec, "removedIds", "coverage.diff", 0),
      changedObjectIds: intRange(diffRec, "changedObjectIds", "coverage.diff", 0),
      changedBindingIds: intRange(diffRec, "changedBindingIds", "coverage.diff", 0),
    },
    skippedSummary: {
      preloadExcluded: intRange(skipRec, "preloadExcluded", "coverage.skippedSummary", 0),
      unknownEligibility: intRange(skipRec, "unknownEligibility", "coverage.skippedSummary", 0),
      lockedEncryptedReleased: intRange(
        skipRec,
        "lockedEncryptedReleased",
        "coverage.skippedSummary",
        0,
      ),
      decodeErrors: intRange(skipRec, "decodeErrors", "coverage.skippedSummary", 0),
    },
    sizeStats: {
      large: {
        p50Bytes: intRange(largeSizeRec, "p50Bytes", "coverage.sizeStats.large", 0),
        p95Bytes: intRange(largeSizeRec, "p95Bytes", "coverage.sizeStats.large", 0),
        p99Bytes: intRange(largeSizeRec, "p99Bytes", "coverage.sizeStats.large", 0),
        maxBytes: intRange(largeSizeRec, "maxBytes", "coverage.sizeStats.large", 0),
        over700KB: intRange(largeSizeRec, "over700KB", "coverage.sizeStats.large", 0),
        over3500KB: intRange(largeSizeRec, "over3500KB", "coverage.sizeStats.large", 0),
      },
      original: {
        p50Bytes: intRange(origSizeRec, "p50Bytes", "coverage.sizeStats.original", 0),
        maxBytes: intRange(origSizeRec, "maxBytes", "coverage.sizeStats.original", 0),
        over3500KB: intRange(origSizeRec, "over3500KB", "coverage.sizeStats.original", 0),
      },
    },
  };
}
