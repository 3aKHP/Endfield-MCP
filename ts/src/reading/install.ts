/**
 * Offline installer for one text snapshot package: the three fixed files of a
 * release directory (or of a directory a download was staged into).
 *
 * Nothing replaces the destination until every check of contract §9 has
 * passed: manifest, coverage, streamed gzip (size cap and digest), streamed
 * decompression (size cap and digest), then the library itself. A failure
 * leaves the previous database untouched and removes the temporary file.
 */

import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { digestMeter } from "../utils/meter.js";
import { createLogger } from "../utils/log.js";
import {
  READING_FILES,
  verifyManifest,
  type ReadingManifest,
} from "./contract.js";
import { readCoverage, readSmallFile } from "./coverage.js";
import { FS_RETRY_LARGE_MS, withFsRetry } from "./fsRetry.js";
import { verifyDatabase } from "./verifyDatabase.js";

export { verifyManifest };

const log = createLogger("ef.reading");

const MANIFEST_MAX_BYTES = 2 ** 20;

/** Read and validate the manifest of a package directory. */
export async function readManifest(folder: string): Promise<ReadingManifest> {
  const bytes = await readSmallFile(
    join(folder, READING_FILES.manifest),
    MANIFEST_MAX_BYTES,
    "清单",
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw Error("清单不是合法的 JSON");
  }
  return verifyManifest(parsed);
}

/**
 * Verify the package in `folder` and place its database at `destination`.
 * Resolves with the verified manifest; rejects without touching `destination`.
 */
export async function install(
  folder: string,
  destination: string,
): Promise<ReadingManifest> {
  const source = resolve(folder);
  const target = resolve(destination);
  if (target === join(source, READING_FILES.database)) {
    throw Error("安装目标不能是数据包目录里的文件");
  }
  const manifest = await readManifest(source);
  const coverage = await readCoverage(source, manifest);
  const gzip = join(source, READING_FILES.gzip);
  const size = (await stat(gzip).catch(() => null))?.size;
  if (size === undefined) throw Error("压缩包缺失");
  if (size !== manifest.gzip.bytes) throw Error("压缩包长度与清单不符");

  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    let failedStage: "read" | "write" | null = null;
    try {
      const reader = createReadStream(gzip);
      const writer = createWriteStream(temporary, { flags: "wx" });
      reader.once("error", () => {
        failedStage ??= "read";
      });
      writer.once("error", () => {
        failedStage ??= "write";
      });
      await pipeline(
        reader,
        digestMeter(manifest.gzip, "压缩包"),
        createGunzip(),
        digestMeter(manifest.database, "数据库"),
        writer,
      );
    } catch (err) {
      // Attribute errnos to their originating stream so unreadable archives are
      // never misreported as disk-full write failures, and corrupt gzip streams
      // (Z_DATA_ERROR, Z_BUF_ERROR) stay distinct from both.
      const code = (err as NodeJS.ErrnoException | null)?.code;
      const reason = err instanceof Error ? err.message : String(err);
      if (typeof code === "string" && code.startsWith("Z_")) {
        throw Error(
          `压缩包损坏或解压失败（${reason}），已安装的文本快照不受影响`,
        );
      }
      if (failedStage === "write" && typeof code === "string" && DISK_ERRNOS.has(code)) {
        throw Error(
          `写入临时文件失败（${reason}）。磁盘可能已满或写入受限，已安装的文本快照不受影响`,
        );
      }
      if (failedStage === "read" && typeof code === "string") {
        throw Error(
          `读取压缩包失败（${reason}），已安装的文本快照不受影响`,
        );
      }
      throw err;
    }
    verifyDatabase(temporary, manifest, coverage);
    await withFsRetry(() => rename(temporary, target), {
      budgetMs: FS_RETRY_LARGE_MS,
    });
    return manifest;
  } finally {
    // On success the destination is already in place, so cleanup trouble
    // (ENOENT after the rename, say, or a scanning antivirus elsewhere) must
    // be reported, not turned into a failed install that discards it.
    await discardTemporary(temporary);
  }
}

/** Best-effort removal of the temporary database; never rejects. */
export async function discardTemporary(path: string): Promise<void> {
  await withFsRetry(() => unlink(path)).catch((err: NodeJS.ErrnoException) => {
    // Gone because the rename moved it: the expected case, stay silent.
    if (err.code === "ENOENT") return;
    log("WARN", `清理临时文件失败：${err.message ?? err}`);
  });
}

/** Errnos that mean the local disk refused a write, not corruption or network. */
export const DISK_ERRNOS = new Set([
  "ENOSPC",
  "EFBIG",
  "EDQUOT",
  "EACCES",
  "EPERM",
  "EIO",
]);

const DISK_HEADROOM_BYTES = 64 * 2 ** 20;

/** Bytes a package needs before download: archive plus the library it expands to. */
export function packageDiskBytes(manifest: ReadingManifest): number {
  return manifest.gzip.bytes + manifest.database.bytes + DISK_HEADROOM_BYTES;
}

/** Bytes needed once the gzip archive is already staged on the target volume. */
export function expandedDiskBytes(manifest: ReadingManifest): number {
  return manifest.database.bytes + DISK_HEADROOM_BYTES;
}
