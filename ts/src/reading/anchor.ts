/**
 * First-release anchor of the text snapshot.
 *
 * The first library a fresh install downloads is not discovered; it is fixed
 * here: the repository, the exact release tag and the SHA-256 of its
 * manifest. The manifest in turn fixes the digests of the other two files, so
 * a fresh install depends on nothing but this package and the pinned release.
 * Later generations arrive through the discovery rules in `discovery.ts`.
 *
 * The anchor names the first data release that passed acceptance. A build
 * whose anchor is empty (`tag` or `manifestSha256` null) keeps the automatic
 * first install off and asks for an explicit import instead; the anchor is
 * not advanced by later releases — they are reached through discovery.
 */

export interface FirstReleaseAnchor {
  repo: string;
  tag: string | null;
  manifestSha256: string | null;
}

export const FIRST_RELEASE: FirstReleaseAnchor = {
  repo: "3aKHP/endfield-data-pipeline",
  tag: "reading-initial_12641590-7_main_12641590-7-r1",
  manifestSha256:
    "0630a84a93ef50f3f72540a6b79c794a1993964dabc8b0c8f54fd7ffd9aeec91",
};

/** Whether the anchor is complete enough to install from. */
export function anchorReady(
  anchor: FirstReleaseAnchor = FIRST_RELEASE,
): boolean {
  return Boolean(
    anchor.tag && /^[a-f0-9]{64}$/.test(anchor.manifestSha256 ?? ""),
  );
}
