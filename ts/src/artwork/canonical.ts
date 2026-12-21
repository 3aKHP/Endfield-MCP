/**
 * Deterministic primitives for consumer-side `efdp-artwork/v1`:
 * canonical JSON, UTF-16 code-unit ordering, SHA-256, IEEE CRC-32,
 * image magic validation, and release tag / version ordering.
 */
import { createHash } from "node:crypto";

export {
  ARTWORK_TAG_PREFIX,
  artworkTag,
  compareArtworkResVersion,
  parseArtworkTag,
  rankArtworkResVersion,
} from "./tag.js";

/** Strict UTF-16 code unit comparator (locale-independent). */
export function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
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
