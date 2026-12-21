/**
 * Consumer side of the `efdp-artwork/v1` contract.
 *
 * Defines supported schema/rule versions, size limits, manifest/index/coverage
 * shapes, acyclic 3-tier identity derivation (`buildFingerprint`, `generation`),
 * and re-exports strict parsers and `STORE` ZIP verification primitives.
 */
import { canonicalJson, compareCodeUnits, sha256Hex } from "./canonical.js";
import {
  ARTWORK_DISK_HEADROOM_BYTES,
  ARTWORK_GROUP_PATTERN,
  ARTWORK_INDEX_GROUP_ID_PATTERN,
  ARTWORK_INITIAL_GROUPS,
  ARTWORK_MATCHED_INDEX_GROUPS,
  ARTWORK_PART_ASSET_PATTERN,
  ARTWORK_READING_SCHEMA,
  ARTWORK_REGION,
  ARTWORK_RULES,
  ARTWORK_SCHEMA,
  ARTWORK_SUPPORTED_READING_RULES,
  ARTWORK_VARIANTS,
  CAS_OBJECT_KEY_RE,
  EXPECTED_GENERATION_RE,
  SUPPORTED_ARTWORK_RULES,
  ZIP_LOCAL_HEADER_FIXED_BYTES,
  partBucketKey,
  type ArtworkInitialGroup,
  type ArtworkVariantName,
} from "./constants.js";

export {
  ARTWORK_DISK_HEADROOM_BYTES,
  ARTWORK_GROUP_PATTERN,
  ARTWORK_INDEX_GROUP_ID_PATTERN,
  ARTWORK_INITIAL_GROUPS,
  ARTWORK_MATCHED_INDEX_GROUPS,
  ARTWORK_PART_ASSET_PATTERN,
  ARTWORK_READING_SCHEMA,
  ARTWORK_REGION,
  ARTWORK_RULES,
  ARTWORK_SCHEMA,
  ARTWORK_SUPPORTED_READING_RULES,
  ARTWORK_VARIANTS,
  CAS_OBJECT_KEY_RE,
  EXPECTED_GENERATION_RE,
  SUPPORTED_ARTWORK_RULES,
  ZIP_LOCAL_HEADER_FIXED_BYTES,
  partBucketKey,
  type ArtworkInitialGroup,
  type ArtworkVariantName,
};

export {
  ARTWORK_TAG_PREFIX,
  artworkTag,
  canonicalJson,
  compareArtworkResVersion,
  compareCodeUnits,
  crc32,
  hasValidImageMagic,
  parseArtworkTag,
  rankArtworkResVersion,
  sha256Hex,
} from "./canonical.js";
export {
  ARTWORK_MEMBER_PATTERN,
  ARTWORK_PART_MAX_BYTES,
  ARTWORK_PART_MAX_MEMBERS,
  StoreZipError,
  parseMemberPath,
  sliceVerifiedMember,
  verifyStoreZip,
  type StoreZipEntryInfo,
  type VerifyStoreZipOptions,
} from "./storeZip.js";

export const ARTWORK_FILES = {
  manifest: "artwork.manifest.json",
  indexGzip: "artwork.index.json.gz",
  index: "artwork.index.json",
  coverage: "artwork.coverage.json",
} as const;

export const ARTWORK_MANIFEST_MAX_BYTES = 2 * 1024 * 1024;
export const ARTWORK_COVERAGE_MAX_BYTES = 2 * 1024 * 1024;
export const ARTWORK_INDEX_GZIP_MAX_BYTES = 16 * 1024 * 1024;
export const ARTWORK_INDEX_MAX_BYTES = 64 * 1024 * 1024;

export const ARTWORK_PUBLISH_KINDS = [
  "new_version",
  "content_revision",
  "compaction",
] as const;
export type ArtworkPublishKind = (typeof ARTWORK_PUBLISH_KINDS)[number];

export const ARTWORK_VERSION_KEYS = [
  "launcher",
  "game",
  "res",
  "main",
  "initial",
] as const;
export type ArtworkVersions = Record<(typeof ARTWORK_VERSION_KEYS)[number], string>;

export class ArtworkContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtworkContractError";
  }
}

export interface ArtworkSelectedEntry {
  group: string;
  name: string;
  md5: string;
  length: number;
}

export interface ArtworkReadingPairing {
  readingSchema: string;
  readingRules: number;
  readingSnapshot: string | null;
  matchedIndexGroups: string[];
  indexDigests: Record<string, string>;
}

export interface ArtworkEligibilityMeta {
  rulesVersion: number;
  allowlistSha256: string;
}

export interface WebpVariantEncoderSpec {
  maxEdge: number;
  format: "webp";
  quality: number;
  method: number;
  alphaQuality: number;
}

export interface PngVariantEncoderSpec {
  maxEdge: null;
  format: "png";
  compressLevel: number;
  optimize: false;
}

export interface ArtworkEncoderMeta {
  adapter: string;
  runtime: string;
  unitypy: string;
  texture2ddecoder: string;
  pillow: string;
  libwebp: string;
  colorSpace: "sRGB";
  stripMetadata: true;
  resample: string;
  rounding: string;
  variants: {
    preview: WebpVariantEncoderSpec;
    large: WebpVariantEncoderSpec;
    original: PngVariantEncoderSpec;
  };
}

export interface ArtworkPartRecord {
  sha256: string;
  releaseTag: string;
  asset: string;
  bytes: number;
  group: string;
  variant: ArtworkVariantName;
  members: number;
  liveMembers: number;
}

export interface ArtworkManifest {
  schema: typeof ARTWORK_SCHEMA;
  rules: number;
  region: string;
  publishKind: ArtworkPublishKind;
  versions: ArtworkVersions;
  revision: number;
  generation: string;
  buildFingerprint: string;
  inputs: {
    selected: string;
    indexes: Record<string, string>;
  };
  readingPairing: ArtworkReadingPairing;
  eligibility: ArtworkEligibilityMeta;
  encoder: ArtworkEncoderMeta;
  producer: {
    name: string;
    version: string;
    commit: string | null;
  };
  groups: string[];
  index: {
    bytes: number;
    sha256: string;
    gzipBytes: number;
    gzipSha256: string;
  };
  coverage: {
    bytes: number;
    sha256: string;
  };
  parts: ArtworkPartRecord[];
}

export type ArtworkReference =
  | {
      scheme: "character_id";
      charId: string;
      kind: "portrait" | "potential";
    }
  | {
      scheme: "sns_node";
      scene: string;
      at: string;
      refIndex: number;
      rawRef: string;
    }
  | {
      scheme: "reading_tag";
      richContentId: string;
      segIndex: number;
      textKey: string;
      rawTag: string;
    };

export interface ArtworkSequenceMeta {
  frameCount: number;
  frameRate: number;
  representativeFrame: number;
  verifiedFrames: number;
}

export interface ArtworkSubject {
  charId?: string;
  names?: Record<string, string>;
}

export interface ArtworkSourceMeta {
  assetPath: string;
  sourceAssetMd5: string;
  width: number;
  height: number;
  hasAlpha: boolean;
  textureFormat: string;
}

export interface ArtworkLogicalVariant {
  mime: "image/webp" | "image/png";
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  hasAlpha: boolean;
}

export interface ArtworkVariantEntry extends ArtworkLogicalVariant {
  partSha256: string;
  member: string;
  offset: number;
}

export interface ArtworkEntry {
  id: string;
  group: string;
  kind: string;
  title: string;
  subject: ArtworkSubject | null;
  variantHint: "m" | "f" | null;
  sequence: ArtworkSequenceMeta | null;
  references: ArtworkReference[];
  source: ArtworkSourceMeta;
  variants: {
    preview: ArtworkVariantEntry;
    large: ArtworkVariantEntry;
    original: ArtworkVariantEntry;
  };
}

export interface ArtworkIndex {
  schema: typeof ARTWORK_SCHEMA;
  rules: number;
  region: string;
  generation: string;
  artworks: ArtworkEntry[];
}

export interface ArtworkCoverage {
  schema: typeof ARTWORK_SCHEMA;
  rules: number;
  region: string;
  generation: string;
  selected: string;
  totals: {
    artworks: number;
    references: number;
    uniqueObjects: {
      preview: number;
      large: number;
      original: number;
    };
    parts: number;
    reusedParts: number;
    newParts: number;
  };
  groups: {
    character: {
      expectedEligible: number;
      located: number;
      decoded: number;
      artworks: number;
      byKind: { portrait: number; potential: number };
    };
    sns: {
      expectedRefs: number;
      boundRefs: number;
      unboundTextRefs: number;
      orphanAssetsExcluded: number;
      artworks: number;
    };
    reading: {
      expectedTags: number;
      boundTags: number;
      expandedCandidates: number;
      artworks: number;
      sequences: number;
      sequencesFullyVerified: number;
    };
  };
  diff: {
    baselineTag: string | null;
    baselineManifestSha256: string | null;
    addedIds: number;
    removedIds: number;
    changedObjectIds: number;
    changedBindingIds: number;
  };
  skippedSummary: {
    preloadExcluded: number;
    unknownEligibility: number;
    lockedEncryptedReleased: number;
    decodeErrors: number;
  };
  sizeStats: {
    large: {
      p50Bytes: number;
      p95Bytes: number;
      p99Bytes: number;
      maxBytes: number;
      over700KB: number;
      over3500KB: number;
    };
    original: {
      p50Bytes: number;
      maxBytes: number;
      over3500KB: number;
    };
  };
}

/** Deterministic canonical member path for a given object SHA-256 and variant mime. */
export function memberPathFor(
  sha256: string,
  mime: "image/webp" | "image/png",
): string {
  const ext = mime === "image/webp" ? "webp" : "png";
  return `objects/${sha256.slice(0, 2)}/${sha256}.${ext}`;
}

/** SHA-256 over deduplicated, UTF-16-sorted `<group> <name> <MD5> <length>\n` lines. */
export function selectedArtworkFingerprint(
  entries: Iterable<ArtworkSelectedEntry>,
): string {
  const lines = new Set<string>();
  for (const entry of entries) {
    lines.add(
      `${entry.group} ${entry.name} ${entry.md5.toUpperCase()} ${entry.length}`,
    );
  }
  const sorted = [...lines].sort(compareCodeUnits);
  return sha256Hex(sorted.length > 0 ? `${sorted.join("\n")}\n` : "");
}

/** Tier 1 identity (`buildFingerprint`) per contract §3.3. */
export function deriveBuildFingerprint(input: {
  rules: number;
  region: string;
  selected: string;
  eligibility: ArtworkEligibilityMeta;
  encoder: ArtworkEncoderMeta;
}): string {
  return sha256Hex(
    canonicalJson([
      ARTWORK_SCHEMA,
      input.rules,
      input.region,
      input.selected,
      input.eligibility,
      input.encoder,
    ]),
  );
}

/** Deterministic reference ordering by canonical JSON representation. */
export function sortArtworkReferences(
  refs: ReadonlyArray<ArtworkReference>,
): ArtworkReference[] {
  return [...refs].sort((a, b) => compareCodeUnits(canonicalJson(a), canonicalJson(b)));
}

function projectLogicalVariant(v: ArtworkLogicalVariant): ArtworkLogicalVariant {
  return {
    mime: v.mime,
    width: v.width,
    height: v.height,
    bytes: v.bytes,
    sha256: v.sha256,
    hasAlpha: v.hasAlpha,
  };
}

/**
 * Tier 2 identity (`generation`) per contract §3.4.
 * Excludes physical part layout (`partSha256`, `member`, `offset`), `revision`, and build time.
 */
export function deriveGeneration(input: {
  rules: number;
  region: string;
  artworks: ReadonlyArray<
    Omit<ArtworkEntry, "variants"> & {
      variants: {
        preview: ArtworkLogicalVariant;
        large: ArtworkLogicalVariant;
        original: ArtworkLogicalVariant;
      };
    }
  >;
}): string {
  const sortedArtworks = [...input.artworks]
    .sort((a, b) => compareCodeUnits(a.id, b.id))
    .map((a) => ({
      id: a.id,
      group: a.group,
      kind: a.kind,
      title: a.title,
      subject: a.subject,
      variantHint: a.variantHint,
      sequence: a.sequence,
      references: sortArtworkReferences(a.references),
      source: a.source,
      variants: {
        preview: projectLogicalVariant(a.variants.preview),
        large: projectLogicalVariant(a.variants.large),
        original: projectLogicalVariant(a.variants.original),
      },
    }));

  return sha256Hex(
    canonicalJson({
      schema: ARTWORK_SCHEMA,
      rules: input.rules,
      region: input.region,
      artworks: sortedArtworks,
    }),
  );
}

export { parseArtworkManifest } from "./validateManifest.js";
export { parseArtworkCoverage, parseArtworkIndex } from "./validateIndex.js";
export { validateArtworkPackage } from "./validatePackage.js";
