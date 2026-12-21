/**
 * First-release anchor of the artwork asset package (`efdp-artwork/v1`).
 *
 * Mirrors `ts/src/reading/anchor.ts`: names the first artwork release that
 * passed full producer + consumer acceptance and multi-client verification.
 * Whenever `artwork sync` downloads that anchored `(repo, tag)` (matching
 * GitHub repository identifiers case-insensitively), the raw manifest SHA-256
 * must match `manifestSha256` exactly before coverage/index/part downloads,
 * CAS commits, generation publication, or `state.json` updates proceed. Later
 * releases continue to arrive through the monotonic discovery rules in
 * `release.ts`; the anchor is never advanced.
 */
import { sha256Hex } from "./canonical.js";
import { DEFAULT_ARTWORK_REPO } from "./release.js";

export interface FirstArtworkReleaseAnchor {
  repo: string;
  tag: string | null;
  manifestSha256: string | null;
}

export const FIRST_ARTWORK_RELEASE: FirstArtworkReleaseAnchor = {
  repo: DEFAULT_ARTWORK_REPO,
  tag: "artwork-initial_12641590-7_main_12641590-7-r1",
  manifestSha256:
    "5e06fb12deacef44297f3995083a64a83baef5175540a1106d9e773f39339953",
};

/** Whether the artwork anchor is complete enough to enforce digest binding. */
export function artworkAnchorReady(
  anchor: FirstArtworkReleaseAnchor = FIRST_ARTWORK_RELEASE,
): boolean {
  return Boolean(
    anchor.tag && /^[a-f0-9]{64}$/.test(anchor.manifestSha256 ?? ""),
  );
}

/**
 * Enforce manifest SHA-256 binding when syncing the anchored first release.
 * No-op for subsequent releases or custom repositories.
 */
export function assertAnchoredArtworkManifest(
  repo: string,
  tag: string,
  manifestBytes: Uint8Array,
  anchor: FirstArtworkReleaseAnchor = FIRST_ARTWORK_RELEASE,
): void {
  if (!artworkAnchorReady(anchor)) return;
  if (repo.toLowerCase() !== anchor.repo.toLowerCase() || tag !== anchor.tag) return;
  const actual = sha256Hex(manifestBytes);
  if (actual !== anchor.manifestSha256) {
    throw new Error(
      `首发图片锚点 ${tag} 的清单摘要校验失败（期望 ${anchor.manifestSha256!.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`,
    );
  }
}
