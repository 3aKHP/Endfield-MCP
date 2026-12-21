/**
 * Dependency-free shared constants for the `efdp-artwork/v1` contract.
 *
 * Kept separate from `contract.ts` and `config.ts` so configuration parsing,
 * release discovery, ZIP verification, and schema validators share a single
 * source of truth without circular dependencies.
 */

export const ARTWORK_GROUP_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
export const ARTWORK_INITIAL_GROUPS = ["character", "sns", "reading"] as const;
export type ArtworkInitialGroup = (typeof ARTWORK_INITIAL_GROUPS)[number];

export const ARTWORK_VARIANTS = ["preview", "large", "original"] as const;
export type ArtworkVariantName = (typeof ARTWORK_VARIANTS)[number];

export const ARTWORK_PART_ASSET_PATTERN =
  /^artwork-part-([a-z][a-z0-9_]{0,31})-(preview|large|original)-([a-f0-9]{16,64})\.zip$/;

export const ARTWORK_INDEX_GROUP_ID_PATTERN = /^[0-9A-F]{8}$/;
export const ARTWORK_MATCHED_INDEX_GROUPS = [
  "42A8FCA6",
  "D6E622F7",
  "1CDDBF1F",
  "7064D8E2",
  "0CE8FA57",
] as const;

export const ARTWORK_PART_MAX_BYTES = 512 * 1024 * 1024;
export const ARTWORK_PART_MAX_MEMBERS = 65534;
export const ZIP_LOCAL_HEADER_FIXED_BYTES = 30;
export const ARTWORK_MEMBER_PATTERN =
  /^objects\/([0-9a-f]{2})\/([0-9a-f]{64})\.(webp|png)$/;

export function partBucketKey(
  group: string,
  variant: ArtworkVariantName,
  sha256: string,
): string {
  return `${group}:${variant}:${sha256}`;
}
