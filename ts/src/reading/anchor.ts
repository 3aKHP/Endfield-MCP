/**
 * First-release anchor of the text snapshot.
 *
 * The first library a fresh install downloads is not discovered; it is fixed
 * here: the repository, the exact release tag and the SHA-256 of its
 * manifest. The manifest in turn fixes the digests of the other two files, so
 * a fresh install depends on nothing but this package and the pinned release.
 * Later generations arrive through the discovery rules in `discovery.ts`.
 *
 * `manifestSha256` is `null` until the first data release has been accepted;
 * while it is, the automatic first install stays off and users import a
 * package explicitly.
 */

export interface FirstReleaseAnchor {
  repo: string;
  tag: string | null;
  manifestSha256: string | null;
}

export const FIRST_RELEASE: FirstReleaseAnchor = {
  repo: "3aKHP/endfield-data-pipeline",
  tag: null,
  manifestSha256: null,
};

/** Whether the anchor is complete enough to install from. */
export function anchorReady(
  anchor: FirstReleaseAnchor = FIRST_RELEASE,
): boolean {
  return Boolean(
    anchor.tag && /^[a-f0-9]{64}$/.test(anchor.manifestSha256 ?? ""),
  );
}
