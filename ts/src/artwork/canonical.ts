/**
 * Deterministic primitives for consumer-side `efdp-artwork/v1`:
 * canonical JSON, UTF-16 code-unit ordering, SHA-256, IEEE CRC-32,
 * image magic validation, and release tag / version ordering.
 */
import { createHash } from "node:crypto";

export const ARTWORK_TAG_PREFIX = "artwork-";

/** Strict UTF-16 code unit comparator (locale-independent). */
export function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function sanitizeTagSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Canonical JSON serialization per `efdp-artwork/v1` §3.1:
 * - UTF-8, no extra whitespace;
 * - object keys sorted by UTF-16 code unit ascending (recursive), skipping `undefined`;
 * - finite JSON numbers only (`-0` normalized to `0`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "boolean" || kind === "string") {
    return JSON.stringify(value);
  }
  if (kind === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`规范 JSON 拒绝非有限数字：${String(value)}`);
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item === undefined) {
        throw new Error(`规范 JSON 拒绝数组中的 undefined（索引 ${i}）`);
      }
      parts.push(canonicalJson(item));
    }
    return `[${parts.join(",")}]`;
  }
  if (kind === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareCodeUnits);
    const parts: string[] = [];
    for (const key of keys) {
      const item = record[key];
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`规范 JSON 不支持的值类型：${kind}`);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Standard IEEE 802.3 CRC-32 (unsigned 32-bit integer) used by ZIP verification. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Verify PNG or static WebP binary magic signature (rejects HTML/JSON/corrupt payloads). */
export function hasValidImageMagic(
  bytes: Uint8Array,
  mime: "image/webp" | "image/png",
): boolean {
  if (mime === "image/png") {
    if (bytes.length < PNG_MAGIC.length) return false;
    for (let i = 0; i < PNG_MAGIC.length; i++) {
      if (bytes[i] !== PNG_MAGIC[i]) return false;
    }
    return true;
  }
  if (bytes.length < 12) return false;
  return (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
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
  const res = match[1];
  const digits = match[2];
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
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return Math.sign(x.length - y.length);
}
