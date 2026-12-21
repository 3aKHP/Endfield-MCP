/**
 * Artwork release discovery and asset download delegation over GitHub Releases.
 *
 * All HTTP traffic flows through `api/readingRelease.ts` (`listReleases`,
 * `downloadAsset`): API tokens apply only to metadata discovery, and part
 * downloads resolve deterministically without extra API round trips.
 */
import {
  downloadAsset,
  listReleases,
  type ReleaseAsset,
  type ReleaseClientOptions,
  type RetryOptions,
} from "../api/readingRelease.js";
import { ARTWORK_PART_ASSET_PATTERN } from "./constants.js";
import {
  compareArtworkResVersion,
  compareCodeUnits,
  parseArtworkTag,
  rankArtworkResVersion,
  type ArtworkPartRecord,
} from "./contract.js";

export const DEFAULT_ARTWORK_REPO = "3aKHP/endfield-data-pipeline";
const DEFAULT_RELEASE_URL_BASE = "https://github.com";
const REPO_ID_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface ArtworkReleaseCandidate {
  tag: string;
  res: string;
  revision: number;
  assets: Map<string, { name: string; size: number; url: string }>;
}

export interface ArtworkReleaseMap {
  candidates: ArtworkReleaseCandidate[];
  byTag: Map<string, ArtworkReleaseCandidate>;
}

/**
 * Discover all published (non-draft, non-prerelease) `artwork-*` releases
 * from the given repository in a single listing call, sorted oldest to newest.
 */
export async function discoverArtworkReleases(
  repo: string,
  options?: ReleaseClientOptions,
): Promise<ArtworkReleaseMap> {
  const releases = await listReleases(repo, options);
  const candidates: ArtworkReleaseCandidate[] = [];
  const byTag = new Map<string, ArtworkReleaseCandidate>();

  for (const release of releases) {
    if (release.draft || release.prerelease) continue;
    const parsed = parseArtworkTag(release.tag);
    if (!parsed || !rankArtworkResVersion(parsed.res)) continue;
    if (byTag.has(release.tag)) continue;

    const assets = new Map<string, ReleaseAsset>();
    for (const asset of release.assets) {
      if (!assets.has(asset.name)) {
        assets.set(asset.name, {
          name: asset.name,
          size: asset.size,
          url: asset.url,
        });
      }
    }

    const candidate: ArtworkReleaseCandidate = {
      tag: release.tag,
      res: parsed.res,
      revision: parsed.revision,
      assets,
    };
    candidates.push(candidate);
    byTag.set(release.tag, candidate);
  }

  candidates.sort((a, b) => {
    const resOrder = compareArtworkResVersion(a.res, b.res);
    if (resOrder !== null && resOrder !== 0) return resOrder;
    if (a.revision !== b.revision) return a.revision - b.revision;
    return compareCodeUnits(a.tag, b.tag);
  });

  return { candidates, byTag };
}

/**
 * Select the target release from a discovered release map.
 * Throws if an explicit pin does not exist among published regular releases.
 */
export function selectTargetArtworkRelease(
  map: ArtworkReleaseMap,
  pin: string | null,
): ArtworkReleaseCandidate | null {
  if (pin !== null) {
    if (!parseArtworkTag(pin)) {
      throw new Error(`锁定的图片发布标签格式无效：${pin}`);
    }
    const pinned = map.byTag.get(pin);
    if (!pinned) {
      throw new Error(`未在正式发布中找到锁定的图片发布标签：${pin}`);
    }
    return pinned;
  }
  return map.candidates.length > 0
    ? map.candidates[map.candidates.length - 1]
    : null;
}

/**
 * Resolve the HTTPS download URL for a referenced artwork part.
 * Uses the discovered release map when available; otherwise constructs a
 * deterministic fixed-repository release download URL with zero extra API calls.
 */
export function partDownloadUrl(
  repo: string,
  part: ArtworkPartRecord,
  map?: ArtworkReleaseMap,
  urlBase?: string,
): string {
  if (!REPO_ID_RE.test(repo)) {
    throw new Error(`发布仓标识无效：${repo}`);
  }
  if (!parseArtworkTag(part.releaseTag)) {
    throw new Error(`分片引用了非法图片发布标签：${part.releaseTag}`);
  }
  const assetMatch = ARTWORK_PART_ASSET_PATTERN.exec(part.asset);
  if (
    !assetMatch ||
    assetMatch[1] !== part.group ||
    assetMatch[2] !== part.variant ||
    !part.sha256.startsWith(assetMatch[3])
  ) {
    throw new Error(`分片资产名不符合契约规范：${part.asset}`);
  }

  const discovered = map?.byTag.get(part.releaseTag)?.assets.get(part.asset);
  if (discovered) return discovered.url;

  const base = (urlBase ?? DEFAULT_RELEASE_URL_BASE).replace(/\/+$/, "");
  return `${base}/${repo}/releases/download/${part.releaseTag}/${part.asset}`;
}

/**
 * Download a release asset to `destPath` under a hard byte cap.
 * Always delegates to `api/readingRelease.ts` without attaching API credentials.
 */
export async function downloadArtworkAsset(
  url: string,
  destPath: string,
  maxBytes: number,
  options?: { fetcher?: typeof fetch; signal?: AbortSignal } & RetryOptions,
): Promise<number> {
  return downloadAsset(
    { name: "", size: 0, url },
    destPath,
    {
      maxBytes,
      fetcher: options?.fetcher,
      signal: options?.signal,
      maxRetries: options?.maxRetries,
      retryBaseDelayMs: options?.retryBaseDelayMs,
      maxRetryDelayMs: options?.maxRetryDelayMs,
    },
  );
}
