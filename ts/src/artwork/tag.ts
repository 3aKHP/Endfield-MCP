/**
 * Dependency-free release tag formatting, parsing, and version ranking for
 * `efdp-artwork/v1`.
 *
 * Kept free of business and I/O imports so configuration parsing (`config.ts`),
 * contract validation, and release discovery share one source of truth.
 */

export const ARTWORK_TAG_PREFIX = "artwork-";

function sanitizeTagSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** Build a canonical `artwork-<sanitized_res>-r<revision>` release tag. */
export function artworkTag(res: string, revision: number): string {
  if (!res || typeof res !== "string") {
    throw new Error("versions.res 必须为非空字符串");
  }
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error(`revision 必须为正整数，收到 ${revision}`);
  }
  return `${ARTWORK_TAG_PREFIX}${sanitizeTagSegment(res)}-r${revision}`;
}

/** Parse a canonical `artwork-<res>-r<N>` tag; anything else yields `null`. */
export function parseArtworkTag(
  tag: string,
): { res: string; revision: number } | null {
  const match = /^artwork-(.+)-r(\d+)$/.exec(tag);
  if (!match) return null;
  const res = match[1]!;
  const digits = match[2]!;
  const revision = Number(digits);
  if (!Number.isSafeInteger(revision) || revision < 1 || String(revision) !== digits) {
    return null;
  }
  return artworkTag(res, revision) === tag ? { res, revision } : null;
}

/** Numeric tuple of a resource version, matching `efdp-reading/v1` ordering. */
export function rankArtworkResVersion(res: string): number[] | null {
  const digits = res.match(/\d+/g);
  if (!digits) return null;
  const tuple = digits.map(Number);
  return tuple.every(Number.isSafeInteger) ? tuple : null;
}

/** Compare two resource versions by numeric tuple; `null` when either is incomparable. */
export function compareArtworkResVersion(a: string, b: string): number | null {
  const x = rankArtworkResVersion(a);
  const y = rankArtworkResVersion(b);
  if (!x || !y) return null;
  const shared = Math.min(x.length, y.length);
  for (let i = 0; i < shared; i++) {
    if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  }
  return Math.sign(x.length - y.length);
}
