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
import { processAlive, processStartTime } from "../utils/process.js";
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

/** The generation stored in `dir`, or `null` when `dir` is not one. */
export async function readGeneration(
  dir: string,
): Promise<GenerationInfo | null> {
  try {
    const manifest = await readManifest(dir);
    const databasePath = join(dir, READING_FILES.database);
    if (!(await stat(databasePath)).isFile()) return null;
    const meta = await readMeta(dir);
    return {
      snapshot: manifest.snapshot,
      tag: tagForManifest(manifest),
      dir,
      databasePath,
      installedAt: meta.installedAt,
      retiredAt: meta.retiredAt,
      manifest,
    };
  } catch {
    return null;
  }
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
  const temporary = `${path}.tmp`;
  await writeFile(temporary, JSON.stringify(meta));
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
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const path of leasePaths(dir, names)) {
    try {
      const owner = JSON.parse(await readFile(path, "utf8")) as {
        pid?: unknown;
        startTime?: unknown;
      };
      if (typeof owner.pid === "number" && processAlive(owner.pid)) {
        if (typeof owner.startTime === "string") {
          const currentStart = processStartTime(owner.pid);
          if (currentStart !== null && currentStart !== owner.startTime) {
            // Same PID now belongs to a newer process (e.g. PID 1 after container
            // restart): the original lease holder is definitely gone.
            await unlink(path).catch(() => undefined);
            continue;
          }
        }
        return true;
      }
      if (Date.now() - (await stat(path)).mtimeMs < LEASE_GRACE_MS) return true;
    } catch {
      // unreadable or dead owner: keep checking the other leases
    }
  }
  return false;
}

/**
 * Mark `dir` as read by this process so pruning leaves it alone. Returns the
 * function that releases the lease; it is also released on process exit.
 */
export async function acquireLease(dir: string): Promise<() => Promise<void>> {
  const path = join(dir, `lease-${process.pid}-${randomUUID()}`);
  await writeFile(
    path,
    JSON.stringify({
      pid: process.pid,
      at: Date.now(),
      startTime: processStartTime(process.pid),
    }),
  );
  let released = false;
  const onExit = () => {
    if (released) return;
    released = true;
    try {
      unlinkSync(path);
    } catch {
      // best effort at exit
    }
  };
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    process.off("exit", onExit);
    await withFsRetry(() => unlink(path)).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      },
    );
  };
  process.once("exit", onExit);
  return release;
}
