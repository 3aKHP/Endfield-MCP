/** Cross-file invariant validation across manifest, index, and coverage (`efdp-artwork/v1` §4, §5, §7.1). */
import {
  ARTWORK_VARIANTS,
  ArtworkContractError,
  ZIP_LOCAL_HEADER_FIXED_BYTES,
  artworkTag,
  partBucketKey,
  type ArtworkCoverage,
  type ArtworkIndex,
  type ArtworkManifest,
  type ArtworkPartRecord,
  type ArtworkVariantName,
} from "./contract.js";

export function validateArtworkPackage(
  manifest: ArtworkManifest,
  index: ArtworkIndex,
  coverage: ArtworkCoverage,
): void {
  if (
    index.schema !== manifest.schema ||
    index.rules !== manifest.rules ||
    index.region !== manifest.region ||
    index.generation !== manifest.generation
  ) {
    throw new ArtworkContractError("图片索引身份字段与清单不一致");
  }
  if (
    coverage.schema !== manifest.schema ||
    coverage.rules !== manifest.rules ||
    coverage.region !== manifest.region ||
    coverage.generation !== manifest.generation ||
    coverage.selected !== manifest.inputs.selected
  ) {
    throw new ArtworkContractError("图片覆盖统计身份字段与清单不一致");
  }

  const partMap = new Map<string, ArtworkPartRecord>();
  const liveMembersByPart = new Map<
    string,
    Map<string, { offset: number; bytes: number; sha256: string; member: string }>
  >();
  for (const part of manifest.parts) {
    const key = partBucketKey(part.group, part.variant, part.sha256);
    partMap.set(key, part);
    liveMembersByPart.set(key, new Map());
  }

  const declaredGroups = new Set(manifest.groups);
  const groupArtworkCounts = new Map<string, number>();
  let totalReferences = 0;
  let charPortrait = 0;
  let charPotential = 0;
  const uniqueObjects: Record<ArtworkVariantName, Set<string>> = {
    preview: new Set(),
    large: new Set(),
    original: new Set(),
  };

  for (const art of index.artworks) {
    if (!declaredGroups.has(art.group)) {
      throw new ArtworkContractError(`作品 ${art.id} 引用了未声明的分组 ${art.group}`);
    }
    groupArtworkCounts.set(art.group, (groupArtworkCounts.get(art.group) ?? 0) + 1);
    totalReferences += art.references.length;
    if (art.group === "character") {
      if (art.kind === "portrait") charPortrait++;
      else if (art.kind === "potential") charPotential++;
    }

    for (const variantName of ARTWORK_VARIANTS) {
      const v = art.variants[variantName];
      uniqueObjects[variantName].add(v.sha256);

      const bucketKey = partBucketKey(art.group, variantName, v.partSha256);
      const part = partMap.get(bucketKey);
      if (!part) {
        throw new ArtworkContractError(
          `作品 ${art.id} (${art.group}/${variantName}) 指向未登记或跨桶的分片摘要`,
        );
      }
      if (v.offset + v.bytes > part.bytes) {
        throw new ArtworkContractError(`作品 ${art.id} (${variantName}) 偏移与长度超出分片边界`);
      }

      const partMembers = liveMembersByPart.get(bucketKey)!;
      const existing = partMembers.get(v.member);
      if (existing) {
        if (existing.offset !== v.offset || existing.bytes !== v.bytes || existing.sha256 !== v.sha256) {
          throw new ArtworkContractError(`同一分片内成员 ${v.member} 出现冲突定位描述`);
        }
      } else {
        partMembers.set(v.member, {
          offset: v.offset,
          bytes: v.bytes,
          sha256: v.sha256,
          member: v.member,
        });
      }
    }
  }

  for (const group of manifest.groups) {
    if ((groupArtworkCounts.get(group) ?? 0) === 0) {
      throw new ArtworkContractError(`已声明分组 ${group} 作品数为 0`);
    }
  }

  const currentTag = artworkTag(manifest.versions.res, manifest.revision);
  let newParts = 0;
  let reusedParts = 0;
  for (const part of manifest.parts) {
    const bucketKey = partBucketKey(part.group, part.variant, part.sha256);
    const liveMap = liveMembersByPart.get(bucketKey)!;
    const liveCount = liveMap.size;
    if (liveCount !== part.liveMembers) {
      throw new ArtworkContractError(`分片 ${part.asset} 的 liveMembers 与索引活跃成员数不一致`);
    }
    const ranges = [...liveMap.values()].sort((a, b) => a.offset - b.offset);
    for (let i = 1; i < ranges.length; i++) {
      const prev = ranges[i - 1]!;
      const cur = ranges[i]!;
      const prevEnd = prev.offset + prev.bytes;
      const curHeaderStart = cur.offset - ZIP_LOCAL_HEADER_FIXED_BYTES - cur.member.length;
      if (curHeaderStart < prevEnd) {
        throw new ArtworkContractError(
          `分片 ${part.asset} 中活跃成员 ${prev.member} 与 ${cur.member} 存在区间重叠`,
        );
      }
    }
    if (part.releaseTag === currentTag) newParts++;
    else reusedParts++;
  }

  if (coverage.totals.artworks !== index.artworks.length) {
    throw new ArtworkContractError("覆盖统计作品总数与索引不一致");
  }
  if (coverage.totals.references !== totalReferences) {
    throw new ArtworkContractError("覆盖统计引用总数与索引不一致");
  }
  for (const variantName of ARTWORK_VARIANTS) {
    if (coverage.totals.uniqueObjects[variantName] !== uniqueObjects[variantName].size) {
      throw new ArtworkContractError(`覆盖统计唯一对象数（${variantName}）与索引不一致`);
    }
  }
  if (
    coverage.totals.parts !== manifest.parts.length ||
    coverage.totals.newParts !== newParts ||
    coverage.totals.reusedParts !== reusedParts
  ) {
    throw new ArtworkContractError("覆盖统计分片计数与清单不一致");
  }
  if (
    coverage.groups.character.artworks !== (groupArtworkCounts.get("character") ?? 0) ||
    coverage.groups.character.byKind.portrait !== charPortrait ||
    coverage.groups.character.byKind.potential !== charPotential ||
    coverage.groups.sns.artworks !== (groupArtworkCounts.get("sns") ?? 0) ||
    coverage.groups.reading.artworks !== (groupArtworkCounts.get("reading") ?? 0)
  ) {
    throw new ArtworkContractError("覆盖统计分组作品数与索引不一致");
  }
}
