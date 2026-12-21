/**
 * One installed generation of the text snapshot.
 *
 * A generation directory mirrors a package — the three fixed files — and adds
 * the extracted database beside them:
 *
 *   generations/<snapshot>/endfield.sqlite
 *   generations/<snapshot>/endfield.sqlite.{manifest,coverage}.json
 *   generations/<snapshot>/endfield.sqlite.gz        (only when it was downloaded)
 *   generations/<snapshot>/meta.json                 (installed and retired time)
 *   generations/<snapshot>/lease-<pid>-<id>          (one per process reading it)
 *
 * A directory counts as a generation only when the manifest is valid and the
 * database carries the manifest's snapshot. Anything else is an interrupted
 * remnant and is ignored.
 */

import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import {
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  processAlive,
  processNamespaceContext,
  processStartTime,
} from "../utils/process.js";
import {
  READING_FILES,
  READING_TABLES,
  type ReadingManifest,
} from "./contract.js";
import { readCoverage } from "./coverage.js";
import { withFsRetry } from "./fsRetry.js";
import { readManifest } from "./install.js";
import { tagForManifest } from "./discovery.js";
import { READING_INDEXES, verifyDatabase } from "./verifyDatabase.js";

/** A lease younger than this keeps its generation even if its pid is gone. */
const LEASE_GRACE_MS = 24 * 60 * 60_000;

export interface GenerationInfo {
  snapshot: string;
  tag: string;
  dir: string;
  databasePath: string;
  installedAt: number;
  /** Set once the generation is neither current nor previous. */
  retiredAt: number | null;
  manifest: ReadingManifest;
}

interface Meta {
  installedAt?: unknown;
  retiredAt?: unknown;
}

/** Read the database identity a reader needs; throws when the file is not usable. */
export function checkDatabaseIdentity(path: string, snapshot?: string): string {
  const db = new Database(path, { readonly: true });
  try {
    const id = identity(db);
    if (snapshot && id !== snapshot)
      throw Error("数据库的代际标识与所在目录不一致");
    return id;
  } finally {
    db.close();
  }
}

function identity(db: Database): string {
  const version = db
    .query<{ user_version: number }, []>("pragma user_version")
    .get();
  if (version?.user_version !== 1) throw Error("数据库的 user_version 不是 1");
  const row = db.query<{ id: string }, []>("select id from snapshot").get();
  if (!row?.id) throw Error("数据库没有代际标识");
  return row.id;
}

/**
 * Check a database the operator named explicitly: it must carry a generation
 * identity and every table of the contract. Returns what is missing.
 */
export function inspectDatabase(path: string): {
  snapshot: string;
  missing: string[];
} {
  const db = new Database(path, { readonly: true });
  try {
    const snapshot = identity(db);
    const rows = db
      .query<
        { name: string },
        []
      >("select name from sqlite_master where type='table'")
      .all();
    const present = new Set(rows.map((r) => r.name));
    // Both entry paths refuse a library that lost a contract index: queries
    // over it would silently degrade to full-table scans.
    const indexNames = new Set(
      db
        .query<{ name: string }, []>(
          "select name from sqlite_master where type='index'",
        )
        .all()
        .map((r) => r.name),
    );
    for (const index of READING_INDEXES) {
      if (!indexNames.has(index)) throw Error(`缺少索引 ${index}`);
    }
    return { snapshot, missing: READING_TABLES.filter((t) => !present.has(t)) };
  } finally {
    db.close();
  }
}

export type GenerationInspection =
  | { status: "ok"; info: GenerationInfo }
  | { status: "incomplete"; reason: string }
  | { status: "unreadable"; reason: string; transient: boolean };

const TRANSIENT_FS_ERRNOS = new Set([
  "EBUSY",
  "EACCES",
  "EPERM",
  "EIO",
  "EMFILE",
  "ENFILE",
  "EAGAIN",
]);

export function isTransientFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && TRANSIENT_FS_ERRNOS.has(code);
}

/**
 * Inspect `dir`, distinguishing a complete generation from an abandoned
 * incomplete remnant (missing database or missing manifest) and from a
 * present generation that failed validation or hit a transient read error.
 */
export async function inspectGenerationDir(
  dir: string,
): Promise<GenerationInspection> {
  const databasePath = join(dir, READING_FILES.database);
  const manifestPath = join(dir, READING_FILES.manifest);
  let hasDb = false;
  try {
    hasDb = (await stat(databasePath)).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return {
        status: "unreadable",
        reason: err instanceof Error ? err.message : String(err),
        transient: isTransientFsError(err),
      };
    }
  }
  let hasManifest = false;
  try {
    hasManifest = (await stat(manifestPath)).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return {
        status: "unreadable",
        reason: err instanceof Error ? err.message : String(err),
        transient: isTransientFsError(err),
      };
    }
  }
  if (!hasDb || !hasManifest) {
    return {
      status: "incomplete",
      reason: !hasDb ? "缺少数据库文件" : "缺少清单文件",
    };
  }
  try {
    const manifest = await readManifest(dir);
    const meta = await readMeta(dir);
    return {
      status: "ok",
      info: {
        snapshot: manifest.snapshot,
        tag: tagForManifest(manifest),
        dir,
        databasePath,
        installedAt: meta.installedAt,
        retiredAt: meta.retiredAt,
        manifest,
      },
    };
  } catch (err) {
    return {
      status: "unreadable",
      reason: err instanceof Error ? err.message : String(err),
      transient: isTransientFsError(err),
    };
  }
}

/** The generation stored in `dir`, or `null` when `dir` is not one. */
export async function readGeneration(
  dir: string,
): Promise<GenerationInfo | null> {
  const inspected = await inspectGenerationDir(dir);
  return inspected.status === "ok" ? inspected.info : null;
}

async function readMeta(
  dir: string,
): Promise<{ installedAt: number; retiredAt: number | null }> {
  let raw: unknown = null;
  try {
    raw = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
  } catch {
    raw = null;
  }
  const meta = (raw ?? {}) as Meta;
  const installedAt =
    typeof meta.installedAt === "number" && Number.isFinite(meta.installedAt)
      ? meta.installedAt
      : (await stat(dir)).mtimeMs;
  return {
    installedAt,
    retiredAt: typeof meta.retiredAt === "number" ? meta.retiredAt : null,
  };
}

export async function writeMeta(
  dir: string,
  meta: { installedAt: number; retiredAt: number | null },
): Promise<void> {
  const path = join(dir, "meta.json");
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(meta), { flag: "wx" });
  await withFsRetry(() => rename(temporary, path));
}

/** Run the complete structural verification on an installed generation. */
export async function verifyGeneration(info: GenerationInfo): Promise<void> {
  const coverage = await readCoverage(info.dir, info.manifest);
  verifyDatabase(info.databasePath, info.manifest, coverage);
}

function leasePaths(dir: string, names: string[]): string[] {
  return names.filter((n) => n.startsWith("lease-")).map((n) => join(dir, n));
}

/** Whether a live or recent lease holds the generation directory. */
export async function hasLiveLease(dir: string): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    // Missing directory has no leases; any other read failure (e.g. EACCES/EBUSY)
    // must conservatively preserve the generation.
    return (err as NodeJS.ErrnoException)?.code !== "ENOENT";
  }
  const currentNs = processNamespaceContext();
  for (const path of leasePaths(dir, names)) {
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(path)).mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      return true;
    }
    const recent = Date.now() - mtimeMs < LEASE_GRACE_MS;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      // Fresh empty/partial/contended leases keep their grace-period protection;
      // transient OS read errors also preserve conservatively.
      if (recent || isTransientFsError(err)) return true;
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      if (recent) return true;
      continue;
    }
    const owner = parsed as {
      pid?: unknown;
      startTime?: unknown;
      bootId?: unknown;
      pidNs?: unknown;
    };
    const hasNs =
      typeof owner.bootId === "string" || typeof owner.pidNs === "string";
    const sameNs =
      hasNs &&
      currentNs !== null &&
      owner.bootId === currentNs.bootId &&
      owner.pidNs === currentNs.pidNs;
    if (hasNs && !sameNs) {
      // Lease belongs to a different boot or PID namespace (e.g. a sibling
      // container sharing a snapshot volume). PIDs cannot be verified across
      // namespaces, so retain conservatively until that process exits and
      // removes its lease file.
      return true;
    }
    if (typeof owner.pid === "number" && processAlive(owner.pid)) {
      if (sameNs && typeof owner.startTime === "string") {
        const currentStart = processStartTime(owner.pid);
        if (currentStart !== null && currentStart !== owner.startTime) {
          // Same boot and PID namespace, different process start time: the
          // original lease holder is positively gone.
          await unlink(path).catch(() => undefined);
          continue;
        }
      }
      return true;
    }
    if (recent) return true;
  }
  return false;
}

/**
 * Mark `dir` as read by this process so pruning leaves it alone. Returns the
 * function that releases the lease; it is also released on process exit.
 */
export async function acquireLease(dir: string): Promise<() => Promise<void>> {
  const id = `${process.pid}-${randomUUID()}`;
  const path = join(dir, `lease-${id}`);
  const temp = join(dir, `.lease-${id}.tmp`);
  const ns = processNamespaceContext();
  const payload = JSON.stringify({
    pid: process.pid,
    at: Date.now(),
    startTime: processStartTime(process.pid),
    ...(ns ? { bootId: ns.bootId, pidNs: ns.pidNs } : {}),
  });
  try {
    await writeFile(temp, payload);
    await withFsRetry(() => rename(temp, path));
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    throw err;
  }
  let released = false;
  const onExit = () => {
    if (released) return;
    try {
      unlinkSync(path);
      released = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") released = true;
    }
  };
  const release = async (): Promise<void> => {
    if (released) return;
    await withFsRetry(() => unlink(path)).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      },
    );
    released = true;
    process.off("exit", onExit);
  };
  process.once("exit", onExit);
  return release;
}
