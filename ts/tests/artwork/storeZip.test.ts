import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ARTWORK_FILES,
  StoreZipError,
  crc32,
  parseArtworkManifest,
  parseMemberPath,
  sha256Hex,
  sliceVerifiedMember,
  verifyStoreZip,
} from "../../src/artwork/contract.js";

const G1_DIR = join(import.meta.dir, "..", "fixtures", "artwork", "g1");

function loadG1MultiMemberPart(): {
  zipBytes: Uint8Array;
  entries: ReturnType<typeof verifyStoreZip>;
} {
  const manifest = parseArtworkManifest(
    JSON.parse(readFileSync(join(G1_DIR, ARTWORK_FILES.manifest), "utf8")),
  );
  // Pick a character/preview part with 3 members
  const part = manifest.parts.find((p) => p.group === "character" && p.variant === "preview")!;
  const zipBytes = new Uint8Array(readFileSync(join(G1_DIR, part.asset)));
  const entries = verifyStoreZip(zipBytes, { verifyPayloads: true });
  expect(entries.length).toBe(3);
  return { zipBytes, entries };
}

/** Build a minimal synthetic ZIP buffer from raw member name/data to test hostile names and magic spoofing. */
function makeRawStoreZip(memberName: string, payload: Uint8Array): Uint8Array {
  const nameBytes = new TextEncoder().encode(memberName);
  const crc = crc32(payload);
  const lfhLen = 30 + nameBytes.length;
  const cdOffset = lfhLen + payload.length;
  const cdLen = 46 + nameBytes.length;
  const total = cdOffset + cdLen + 22;
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);

  // LFH
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, 20, true);
  v.setUint16(12, 0x0021, true);
  v.setUint32(14, crc, true);
  v.setUint32(18, payload.length, true);
  v.setUint32(22, payload.length, true);
  v.setUint16(26, nameBytes.length, true);
  out.set(nameBytes, 30);
  out.set(payload, lfhLen);

  // CD
  v.setUint32(cdOffset + 0, 0x02014b50, true);
  v.setUint16(cdOffset + 4, 20, true);
  v.setUint16(cdOffset + 6, 20, true);
  v.setUint16(cdOffset + 14, 0x0021, true);
  v.setUint32(cdOffset + 16, crc, true);
  v.setUint32(cdOffset + 20, payload.length, true);
  v.setUint32(cdOffset + 24, payload.length, true);
  v.setUint16(cdOffset + 28, nameBytes.length, true);
  v.setUint32(cdOffset + 42, 0, true);
  out.set(nameBytes, cdOffset + 46);

  // EOCD
  const eocdPos = cdOffset + cdLen;
  v.setUint32(eocdPos + 0, 0x06054b50, true);
  v.setUint16(eocdPos + 8, 1, true);
  v.setUint16(eocdPos + 10, 1, true);
  v.setUint32(eocdPos + 12, cdLen, true);
  v.setUint32(eocdPos + 16, cdOffset, true);
  return out;
}

describe("artwork consumer STORE ZIP: strict container negative matrix", () => {
  test("verifies frozen G1 parts and slices verified members cleanly", () => {
    const { zipBytes, entries } = loadG1MultiMemberPart();
    expect(entries[0].offset).toBe(110);
    for (const e of entries) {
      const sliced = sliceVerifiedMember(zipBytes, e.member, e.offset, e.bytes);
      expect(sha256Hex(sliced)).toBe(e.sha256);
    }
  });

  test("rejects path traversal, wrong prefix, HTML magic spoofing, and out-of-bounds slices", () => {
    const html = new TextEncoder().encode("<!doctype html><html>not-an-image</html>");
    const htmlSha = sha256Hex(html);

    expect(() => parseMemberPath("../etc/passwd")).toThrow(StoreZipError);
    expect(() => parseMemberPath(`/objects/${htmlSha.slice(0, 2)}/${htmlSha}.webp`)).toThrow(
      StoreZipError,
    );
    expect(() => parseMemberPath(`objects/ff/${"0".repeat(64)}.webp`)).toThrow(StoreZipError);

    // Traversal inside a syntactically valid ZIP
    const traversalZip = makeRawStoreZip("objects/aa/../../evil.webp", html);
    expect(() => verifyStoreZip(traversalZip)).toThrow(StoreZipError);

    // Valid member name matching SHA-256 of HTML payload -> rejected by WebP/PNG magic check
    const spoofedWebpZip = makeRawStoreZip(
      `objects/${htmlSha.slice(0, 2)}/${htmlSha}.webp`,
      html,
    );
    expect(() => verifyStoreZip(spoofedWebpZip)).toThrow(StoreZipError);

    const spoofedPngZip = makeRawStoreZip(
      `objects/${htmlSha.slice(0, 2)}/${htmlSha}.png`,
      html,
    );
    expect(() => verifyStoreZip(spoofedPngZip)).toThrow(StoreZipError);

    // Out-of-bounds & sub-minimum offset slice
    const { zipBytes, entries } = loadG1MultiMemberPart();
    expect(() => sliceVerifiedMember(zipBytes, entries[0].member, 109, entries[0].bytes)).toThrow(
      StoreZipError,
    );
    expect(() => sliceVerifiedMember(zipBytes, entries[0].member, entries[0].offset, zipBytes.length)).toThrow(
      StoreZipError,
    );
  });

  test("rejects Extra Field, comments, ZIP64, non-STORE, Data Descriptor, LFH/CD mismatch, overlap, duplicate, and payload tamper", () => {
    const { zipBytes, entries } = loadG1MultiMemberPart();
    const eocdPos = zipBytes.length - 22;
    const cdOffset = new DataView(zipBytes.buffer).getUint32(eocdPos + 16, true);
    const firstCdLen = 46 + entries[0].member.length;
    const secondCdLen = 46 + entries[1].member.length;

    // 1. Extra Field in LFH
    const extraLfh = new Uint8Array(zipBytes);
    new DataView(extraLfh.buffer).setUint16(28, 2, true);
    expect(() => verifyStoreZip(extraLfh)).toThrow(StoreZipError);

    // 2. Archive comment
    const withComment = new Uint8Array(zipBytes.length + 2);
    withComment.set(zipBytes, 0);
    new DataView(withComment.buffer).setUint16(zipBytes.length - 2, 2, true);
    expect(() => verifyStoreZip(withComment)).toThrow(StoreZipError);

    // 3. ZIP64 sentinel
    const zip64 = new Uint8Array(zipBytes);
    new DataView(zip64.buffer).setUint32(eocdPos + 12, 0xffffffff, true);
    expect(() => verifyStoreZip(zip64)).toThrow(StoreZipError);

    // 4. Non-STORE method (8 = Deflate)
    const nonStore = new Uint8Array(zipBytes);
    new DataView(nonStore.buffer).setUint16(8, 8, true);
    new DataView(nonStore.buffer).setUint16(cdOffset + 10, 8, true);
    expect(() => verifyStoreZip(nonStore)).toThrow(StoreZipError);

    // 5. Data Descriptor flag
    const dataDesc = new Uint8Array(zipBytes);
    new DataView(dataDesc.buffer).setUint16(6, 0x0008, true);
    new DataView(dataDesc.buffer).setUint16(cdOffset + 8, 0x0008, true);
    expect(() => verifyStoreZip(dataDesc)).toThrow(StoreZipError);

    // 6. LFH/CD filename mismatch
    const nameMismatch = new Uint8Array(zipBytes);
    nameMismatch[30] = 0x5a;
    expect(() => verifyStoreZip(nameMismatch)).toThrow(StoreZipError);

    // 7. Overlapping member offset
    const overlap = new Uint8Array(zipBytes);
    new DataView(overlap.buffer).setUint32(cdOffset + firstCdLen + 42, 0, true);
    expect(() => verifyStoreZip(overlap)).toThrow(StoreZipError);

    // 8. Duplicate member (copy CD entry 0 over CD entry 1)
    const duplicate = new Uint8Array(zipBytes);
    duplicate.set(zipBytes.subarray(cdOffset, cdOffset + firstCdLen), cdOffset + firstCdLen);
    expect(() => verifyStoreZip(duplicate)).toThrow(StoreZipError);

    // 9. Unsorted CD entries (swap entry 0 and 1)
    const unsorted = new Uint8Array(zipBytes);
    unsorted.set(zipBytes.subarray(cdOffset + firstCdLen, cdOffset + firstCdLen + secondCdLen), cdOffset);
    unsorted.set(zipBytes.subarray(cdOffset, cdOffset + firstCdLen), cdOffset + secondCdLen);
    expect(() => verifyStoreZip(unsorted)).toThrow(StoreZipError);

    // 10. Payload byte tamper
    const tampered = new Uint8Array(zipBytes);
    const pos = entries[0].offset + 12;
    tampered[pos] = (tampered[pos] ^ 0xff) & 0xff;
    expect(() => verifyStoreZip(tampered)).toThrow(StoreZipError);
  });
});
