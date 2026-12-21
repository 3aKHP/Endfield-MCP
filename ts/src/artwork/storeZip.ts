/**
 * Consumer-side strict read-only `STORE` ZIP verifier and slice reader per
 * `efdp-artwork/v1` §6.
 *
 * Never invokes a general-purpose archive extractor and never constructs
 * filesystem paths from archive entries. All payloads are read strictly by
 * verified offset + byte length and checked against member SHA-256 and image
 * magic bytes.
 */
import { compareCodeUnits, crc32, hasValidImageMagic, sha256Hex } from "./canonical.js";
import {
  ARTWORK_MEMBER_PATTERN,
  ARTWORK_PART_MAX_BYTES,
  ARTWORK_PART_MAX_MEMBERS,
  ZIP_LOCAL_HEADER_FIXED_BYTES,
} from "./constants.js";

export {
  ARTWORK_MEMBER_PATTERN,
  ARTWORK_PART_MAX_BYTES,
  ARTWORK_PART_MAX_MEMBERS,
  ZIP_LOCAL_HEADER_FIXED_BYTES,
};

const LFH_SIG = 0x04034b50;
const CD_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP_VERSION = 20;
const ZIP_MOD_TIME = 0x0000;
const ZIP_MOD_DATE = 0x0021;
const LFH_FIXED_BYTES = ZIP_LOCAL_HEADER_FIXED_BYTES;
const CD_FIXED_BYTES = 46;
const EOCD_FIXED_BYTES = 22;

export class StoreZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreZipError";
  }
}

export interface StoreZipEntryInfo {
  member: string;
  sha256: string;
  ext: "webp" | "png";
  mime: "image/webp" | "image/png";
  localHeaderOffset: number;
  offset: number;
  bytes: number;
  crc32: number;
}

export interface VerifyStoreZipOptions {
  /** Verify every member's CRC-32, SHA-256 and image magic bytes (default true). */
  verifyPayloads?: boolean;
  /** Maximum permitted archive byte length (default 512 MiB). */
  maxBytes?: number;
}

function decodeStrictAscii(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b > 0x7f) {
      throw new StoreZipError(`分片 ZIP 文件名包含非 ASCII 字节 0x${b.toString(16)}`);
    }
    out += String.fromCharCode(b);
  }
  return out;
}

/** Parse and validate a strict `objects/<xx>/<64hex>.<ext>` member path. */
export function parseMemberPath(member: string): {
  prefix: string;
  sha256: string;
  ext: "webp" | "png";
  mime: "image/webp" | "image/png";
} {
  const match = ARTWORK_MEMBER_PATTERN.exec(member);
  if (!match) {
    throw new StoreZipError(`图片分片成员路径不符合规范：${JSON.stringify(member)}`);
  }
  const prefix = match[1];
  const hash = match[2];
  const ext = match[3] as "webp" | "png";
  if (hash.slice(0, 2) !== prefix) {
    throw new StoreZipError(`分片成员目录前缀 ${prefix} 与摘要 ${hash} 不一致`);
  }
  return {
    prefix,
    sha256: hash,
    ext,
    mime: ext === "webp" ? "image/webp" : "image/png",
  };
}

/**
 * Verify a strict non-ZIP64 `STORE` ZIP archive in memory and return all
 * member descriptors. Rejects compression, ZIP64, Extra Fields, comments,
 * Data Descriptors, path traversal, overlapping ranges, and LFH/CD mismatches.
 */
export function verifyStoreZip(
  zipBytes: Uint8Array,
  options: VerifyStoreZipOptions = {},
): StoreZipEntryInfo[] {
  const maxBytes = options.maxBytes ?? ARTWORK_PART_MAX_BYTES;
  const verifyPayloads = options.verifyPayloads ?? true;

  if (zipBytes.length < EOCD_FIXED_BYTES) {
    throw new StoreZipError(`分片 ZIP 体积过小（${zipBytes.length} 字节）`);
  }
  if (zipBytes.length > maxBytes) {
    throw new StoreZipError(`分片 ZIP 体积 ${zipBytes.length} 超过上限 ${maxBytes}`);
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const eocdPos = zipBytes.length - EOCD_FIXED_BYTES;
  if (view.getUint32(eocdPos, true) !== EOCD_SIG) {
    throw new StoreZipError("分片 ZIP 尾部缺少标准 EOCD 签名（禁止归档注释或 ZIP64）");
  }

  const diskNumber = view.getUint16(eocdPos + 4, true);
  const cdStartDisk = view.getUint16(eocdPos + 6, true);
  const entriesOnDisk = view.getUint16(eocdPos + 8, true);
  const totalEntries = view.getUint16(eocdPos + 10, true);
  const cdSize = view.getUint32(eocdPos + 12, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  const commentLen = view.getUint16(eocdPos + 20, true);

  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new StoreZipError("禁止多卷分片 ZIP");
  }
  if (commentLen !== 0) {
    throw new StoreZipError("禁止 ZIP 归档注释");
  }
  if (
    entriesOnDisk !== totalEntries ||
    totalEntries === 0 ||
    totalEntries >= 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new StoreZipError("分片 ZIP 的 EOCD 计数或偏移无效（禁止 ZIP64 与空分片）");
  }
  if (cdOffset + cdSize !== eocdPos) {
    throw new StoreZipError("分片 ZIP 中央目录区间与 EOCD 不连续");
  }

  const entries: StoreZipEntryInfo[] = [];
  let cdPos = cdOffset;
  let expectedLocalPos = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cdPos + CD_FIXED_BYTES > eocdPos) {
      throw new StoreZipError(`分片 ZIP 中央目录条目 #${i} 截断`);
    }
    if (view.getUint32(cdPos + 0, true) !== CD_SIG) {
      throw new StoreZipError(`分片 ZIP 中央目录条目 #${i} 签名无效`);
    }

    const versionMadeBy = view.getUint16(cdPos + 4, true);
    const versionNeeded = view.getUint16(cdPos + 6, true);
    const flags = view.getUint16(cdPos + 8, true);
    const method = view.getUint16(cdPos + 10, true);
    const modTime = view.getUint16(cdPos + 12, true);
    const modDate = view.getUint16(cdPos + 14, true);
    const expectedCrc = view.getUint32(cdPos + 16, true);
    const compressedSize = view.getUint32(cdPos + 20, true);
    const uncompressedSize = view.getUint32(cdPos + 24, true);
    const nameLen = view.getUint16(cdPos + 28, true);
    const extraLen = view.getUint16(cdPos + 30, true);
    const fileCommentLen = view.getUint16(cdPos + 32, true);
    const diskStart = view.getUint16(cdPos + 34, true);
    const internalAttrs = view.getUint16(cdPos + 36, true);
    const externalAttrs = view.getUint32(cdPos + 38, true);
    const localHeaderOffset = view.getUint32(cdPos + 42, true);

    if (versionMadeBy !== ZIP_VERSION || versionNeeded !== ZIP_VERSION) {
      throw new StoreZipError(`分片 ZIP 条目 #${i} 版本头不符合规范`);
    }
    if (flags !== 0 || method !== 0) {
      throw new StoreZipError(`分片 ZIP 条目 #${i} 仅允许无标志 STORE 方式`);
    }
    if (modTime !== ZIP_MOD_TIME || modDate !== ZIP_MOD_DATE) {
      throw new StoreZipError(`分片 ZIP 条目 #${i} 时间戳非固定规范值`);
    }
    if (extraLen !== 0 || fileCommentLen !== 0) {
      throw new StoreZipError(`分片 ZIP 条目 #${i} 禁止包含 Extra Field 或文件注释`);
    }
    if (diskStart !== 0 || internalAttrs !== 0 || externalAttrs !== 0) {
      throw new StoreZipError(`分片 ZIP 条目 #${i} 禁止非零磁盘号或属性`);
    }
    if (compressedSize !== uncompressedSize || compressedSize === 0 || compressedSize === 0xffffffff) {
      throw new StoreZipError(`分片 ZIP 条目 #${i} 有效载荷长度异常`);
    }
    if (cdPos + CD_FIXED_BYTES + nameLen > eocdPos) {
      throw new StoreZipError(`分片 ZIP 条目 #${i} 文件名越界`);
    }

    const nameSlice = zipBytes.subarray(cdPos + CD_FIXED_BYTES, cdPos + CD_FIXED_BYTES + nameLen);
    const member = decodeStrictAscii(nameSlice);
    const parsed = parseMemberPath(member);

    if (i > 0) {
      const cmp = compareCodeUnits(entries[i - 1].member, member);
      if (cmp === 0) throw new StoreZipError(`分片 ZIP 存在重复成员：${member}`);
      if (cmp > 0) throw new StoreZipError(`分片 ZIP 成员未按 UTF-16 码元升序排列：${member}`);
    }

    if (localHeaderOffset !== expectedLocalPos) {
      throw new StoreZipError(`分片 ZIP 成员 ${member} 区间存在重叠或空隙`);
    }
    const dataOffset = localHeaderOffset + LFH_FIXED_BYTES + nameLen;
    const dataEnd = dataOffset + uncompressedSize;
    if (dataEnd > cdOffset) {
      throw new StoreZipError(`分片 ZIP 成员 ${member} 数据区间越界`);
    }

    if (view.getUint32(localHeaderOffset + 0, true) !== LFH_SIG) {
      throw new StoreZipError(`分片 ZIP 成员 ${member} 缺少 LFH 签名`);
    }
    if (
      view.getUint16(localHeaderOffset + 4, true) !== ZIP_VERSION ||
      view.getUint16(localHeaderOffset + 6, true) !== 0 ||
      view.getUint16(localHeaderOffset + 8, true) !== 0 ||
      view.getUint16(localHeaderOffset + 10, true) !== ZIP_MOD_TIME ||
      view.getUint16(localHeaderOffset + 12, true) !== ZIP_MOD_DATE ||
      view.getUint32(localHeaderOffset + 14, true) !== expectedCrc ||
      view.getUint32(localHeaderOffset + 18, true) !== uncompressedSize ||
      view.getUint32(localHeaderOffset + 22, true) !== uncompressedSize ||
      view.getUint16(localHeaderOffset + 26, true) !== nameLen ||
      view.getUint16(localHeaderOffset + 28, true) !== 0
    ) {
      throw new StoreZipError(`分片 ZIP 成员 ${member} 的 LFH 与 CD 头不一致`);
    }
    for (let k = 0; k < nameLen; k++) {
      if (zipBytes[localHeaderOffset + LFH_FIXED_BYTES + k] !== nameSlice[k]) {
        throw new StoreZipError(`分片 ZIP 成员 ${member} 的 LFH 与 CD 文件名不一致`);
      }
    }

    if (verifyPayloads) {
      const payload = zipBytes.subarray(dataOffset, dataEnd);
      if (crc32(payload) !== expectedCrc) {
        throw new StoreZipError(`分片 ZIP 成员 ${member} CRC-32 校验失败`);
      }
      if (!hasValidImageMagic(payload, parsed.mime)) {
        throw new StoreZipError(`分片 ZIP 成员 ${member} 未通过 ${parsed.mime} 魔数校验`);
      }
      if (sha256Hex(payload) !== parsed.sha256) {
        throw new StoreZipError(`分片 ZIP 成员 ${member} SHA-256 校验失败`);
      }
    }

    entries.push({
      member,
      sha256: parsed.sha256,
      ext: parsed.ext,
      mime: parsed.mime,
      localHeaderOffset,
      offset: dataOffset,
      bytes: uncompressedSize,
      crc32: expectedCrc,
    });

    expectedLocalPos = dataEnd;
    cdPos += CD_FIXED_BYTES + nameLen;
  }

  if (cdPos !== eocdPos) {
    throw new StoreZipError("分片 ZIP 中央目录存在尾随多余字节");
  }
  if (expectedLocalPos !== cdOffset) {
    throw new StoreZipError("分片 ZIP 末尾成员与中央目录之间存在空隙");
  }

  return entries;
}

/**
 * Directly slice a member payload by verified offset and byte length, validating
 * image magic bytes and SHA-256 before returning.
 */
export function sliceVerifiedMember(
  zipBytes: Uint8Array,
  member: string,
  offset: number,
  bytes: number,
  expectedCrc32?: number,
): Uint8Array {
  const parsed = parseMemberPath(member);
  const minOffset = LFH_FIXED_BYTES + member.length;
  if (!Number.isSafeInteger(offset) || offset < minOffset) {
    throw new StoreZipError(`成员 ${member} 偏移量 ${offset} 低于合法下限 ${minOffset}`);
  }
  if (!Number.isSafeInteger(bytes) || bytes < 1 || offset + bytes > zipBytes.length) {
    throw new StoreZipError(`成员 ${member} 切片区间越界`);
  }
  const slice = zipBytes.subarray(offset, offset + bytes);
  if (!hasValidImageMagic(slice, parsed.mime)) {
    throw new StoreZipError(`成员 ${member} 未通过 ${parsed.mime} 魔数校验`);
  }
  if (expectedCrc32 !== undefined && crc32(slice) !== expectedCrc32) {
    throw new StoreZipError(`成员 ${member} CRC-32 校验不匹配`);
  }
  const actualSha = sha256Hex(slice);
  if (actualSha !== parsed.sha256) {
    throw new StoreZipError(`成员 ${member} 内容摘要不匹配`);
  }
  return slice;
}
