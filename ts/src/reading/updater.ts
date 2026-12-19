/**
 * Release orchestration: which release to install, and how its three fixed
 * files reach a staging area.
 *
 * The API client fetches; the discovery rules choose; the generation store
 * owns every local change. This module connects them. Its trust rule is that
 * the manifest is obtained first and decides everything else: the anchor's
 * fixed digest (first install) or the release repository's own listing
 * (updates) vouches for the manifest, and the manifest vouches for the other
 * two files by length and SHA-256.
 */

import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  downloadAsset,
  listReleases,
  readAsset,
  type Release,
  type ReleaseAsset,
} from "../api/readingRelease.js";
import { anchorReady, type FirstReleaseAnchor } from "./anchor.js";
import {
  COVERAGE_MAX_BYTES,
  READING_FILES,
  verifyManifest,
  type ReadingManifest,
} from "./contract.js";
import {
  keyOfManifest,
  readingTag,
  selectReadingRelease,
  tagForManifest,
  type ReadingTag,
} from "./discovery.js";
import { DISK_ERRNOS, packageDiskBytes } from "./install.js";
import type { GenerationInfo } from "./generation.js";
import type { GenerationStore, StagingArea } from "./store.js";

const METADATA_MAX_BYTES = 2 ** 20;
const RELEASE_ORIGIN = "https://github.com";
const PACKAGE_FILES = [
  READING_FILES.manifest,
  READING_FILES.coverage,
  READING_FILES.gzip,
] as const;

export interface UpdaterOptions {
  /** The pinned release repository, `owner/name`. */
  repo: string;
  token?: string | null;
  /** Fetch implementation; tests inject a stub. */
  fetcher?: typeof fetch;
  /** Aborts whatever transfer is running. */
  signal?: AbortSignal;
}

export interface UpdateOutcome {
  /** The release the rules chose, or `null` when nothing newer is allowed. */
  chosen: Release | null;
  installed: GenerationInfo | null;
  changed: boolean;
  skipped: Array<{ tag: string; reason: string }>;
}

interface Sources {
  manifest: ReleaseAsset;
  coverage: ReleaseAsset;
  gzip: ReleaseAsset;
  /** Digest the manifest bytes must have before anything else is fetched. */
  manifestSha256: string | null;
  /** The release the package must belong to, when known. */
  tag: string | null;
}

function releaseSources(release: Release): Sources {
  const asset = (name: string): ReleaseAsset => {
    const found = release.assets.find((a) => a.name === name);
    if (!found) throw Error(`Release ${release.tag} 缺少资产 ${name}`);
    return found;
  };
  return {
    manifest: asset(READING_FILES.manifest),
    coverage: asset(READING_FILES.coverage),
    gzip: asset(READING_FILES.gzip),
    manifestSha256: null,
    tag: release.tag,
  };
}

/** Fixed download URLs of the anchored release; no listing is involved. */
function anchorSources(
  repo: string,
  tag: string,
  manifestSha256: string,
): Sources {
  const url = (name: string): ReleaseAsset => ({
    name,
    size: 0,
    url: `${RELEASE_ORIGIN}/${repo}/releases/download/${encodeURIComponent(tag)}/${name}`,
  });
  return {
    manifest: url(READING_FILES.manifest),
    coverage: url(READING_FILES.coverage),
    gzip: url(READING_FILES.gzip),
    manifestSha256,
    tag,
  };
}

async function fetchManifest(
  sources: Sources,
  transfer: { fetcher?: typeof fetch; signal?: AbortSignal },
): Promise<{ manifest: ReadingManifest; bytes: Buffer }> {
  const bytes = await readAsset(sources.manifest, {
    ...transfer,
    maxBytes: METADATA_MAX_BYTES,
  });
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (sources.manifestSha256 && digest !== sources.manifestSha256) {
    throw Error("清单摘要与内置的首发锚点不符，已拒绝安装");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw Error("下载的清单不是合法的 JSON");
  }
  const manifest = verifyManifest(parsed);
  const belongsTo = tagForManifest(manifest);
  if (sources.tag && belongsTo !== sources.tag) {
    throw Error(
      `清单所属的发布（${belongsTo}）与所选 Release（${sources.tag}）不一致`,
    );
  }
  for (const [asset, expected] of [
    [sources.coverage, manifest.coverage.bytes],
    [sources.gzip, manifest.gzip.bytes],
  ] as const) {
    if (asset.size > 0 && asset.size !== expected)
      throw Error(`资产 ${asset.name} 的大小与清单不符`);
  }
  return { manifest, bytes };
}

/**
 * Readable transfer failures: a raw fetch or filesystem error says nothing
 * about what to do next, and since the store is only ever changed after
 * verification, a failed transfer has left whatever is installed alone.
 * Errors that already carry a Chinese message of this layer pass through.
 */
function transferFailure(err: unknown): unknown {
  const reason = err instanceof Error ? err.message : String(err);
  if (/[\u4e00-\u9fff]/.test(reason)) return err;
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string" && DISK_ERRNOS.has(code)) {
    return Error(
      `写入下载的发布文件失败（${reason}）。磁盘可能已满或写入受限，已安装的文本快照不受影响`,
    );
  }
  return Error(
    `下载发布文件中断（${reason}）。已安装的文本快照不受影响，可重新运行安装或更新`,
  );
}

/** Download the three files of one release into the staging package directory. */
async function downloadPackage(
  sources: Sources,
  staging: StagingArea,
  options: UpdaterOptions,
): Promise<string> {
  const transfer = { fetcher: options.fetcher, signal: options.signal };
  try {
    const { manifest, bytes } = await fetchManifest(sources, transfer);
    // Check free space before downloading the large gzip archive.
    await staging.requireSpace(packageDiskBytes(manifest));
    const file = (name: string) => join(staging.packageDir, name);
    await writeFile(file(READING_FILES.manifest), bytes);
    await downloadAsset(sources.coverage, file(READING_FILES.coverage), {
      ...transfer,
      maxBytes: manifest.coverage.bytes,
    });
    await downloadAsset(sources.gzip, file(READING_FILES.gzip), {
      ...transfer,
      maxBytes: manifest.gzip.bytes,
    });
    return staging.packageDir;
  } catch (err) {
    throw transferFailure(err);
  }
}

/** Every release of the pinned repository, across all pages. */
export function discover(options: UpdaterOptions): Promise<Release[]> {
  return listReleases(options.repo, {
    token: options.token,
    fetcher: options.fetcher,
    signal: options.signal,
  });
}

/**
 * Check for a newer allowed generation and install it when there is one.
 * The store decides whether the pointers move; readers keep their generation.
 */
export async function update(
  store: GenerationStore,
  options: UpdaterOptions & { pin?: ReadingTag | null },
): Promise<UpdateOutcome> {
  const current = await store.current();
  const { chosen, skipped } = selectReadingRelease(
    await discover(options),
    current ? keyOfManifest(current.manifest) : null,
    { pin: options.pin ?? null },
  );
  if (!chosen)
    return { chosen: null, installed: null, changed: false, skipped };
  const sources = releaseSources(chosen);
  const outcome = await store.install(
    (staging) => downloadPackage(sources, staging, options),
    { rejectDowngrade: !options.pin },
  );
  return { chosen, installed: outcome.info, changed: outcome.changed, skipped };
}

/**
 * Install the first generation: the pinned release when one is set, otherwise
 * the first-release anchor fixed in this program. Without either, nothing is
 * downloaded and the caller is told how to import a package.
 */
export async function installFirst(
  store: GenerationStore,
  options: UpdaterOptions & {
    anchor: FirstReleaseAnchor;
    pin?: ReadingTag | null;
  },
): Promise<GenerationInfo> {
  if (options.pin) {
    const tag = readingTag(options.pin.res, options.pin.revision);
    const release = (await discover(options)).find(
      (r) => r.tag === tag && !r.draft && !r.prerelease,
    );
    if (!release) throw Error(`锁定的文本快照代际 ${tag} 不存在或尚未发布`);
    const sources = releaseSources(release);
    return (
      await store.install((staging) =>
        downloadPackage(sources, staging, options),
      )
    ).info;
  }
  if (!anchorReady(options.anchor)) {
    throw Error(
      "本版本没有内置首发文本快照锚点。请用 endfield-mcp story import <数据包目录> 导入受信任的三件套",
    );
  }
  const sources = anchorSources(
    options.repo,
    options.anchor.tag!,
    options.anchor.manifestSha256!,
  );
  return (
    await store.install((staging) => downloadPackage(sources, staging, options))
  ).info;
}
