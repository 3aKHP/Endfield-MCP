/**
 * Generation store: where installed text snapshots live.
 *
 * Reading is lock-free: pointers are plain files replaced by atomic rename,
 * a generation directory is immutable once complete, and a reader opens one
 * database for the life of its process. Writing (installing, pruning) is
 * serialized by the store lock and implemented in `storeWriter.ts`.
 *
 * One process reads exactly one generation, the one `resolve()` returned when
 * it started. A newer generation installed later only moves the pointers; it
 * is used after a restart.
 */

import { access } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { READING_FILES } from "./contract.js";
import {
  acquireLease,
  checkDatabaseIdentity,
  readGeneration,
  verifyGeneration,
  type GenerationInfo,
} from "./generation.js";
import {
  ensureLayout,
  generationPath,
  listGenerations,
  readPointer,
  storePaths,
  type StorePaths,
} from "./layout.js";
import {
  installCandidate,
  pruneGenerations,
  type InstallOutcome,
  type PreparePackage,
  type WriterOptions,
} from "./storeWriter.js";

export type { GenerationInfo } from "./generation.js";
export type {
  InstallOutcome,
  PreparePackage,
  StagingArea,
} from "./storeWriter.js";

export interface Resolution {
  info: GenerationInfo | null;
  /** The generation `current` named, when a different one had to be used. */
  fellBackFrom: string | null;
  /** Why a candidate was skipped, keyed by snapshot. */
  rejected: Record<string, string>;
}

/** The three files a package directory must hold. */
const PACKAGE_FILES = [
  READING_FILES.manifest,
  READING_FILES.coverage,
  READING_FILES.gzip,
] as const;

/**
 * The cheap damage check of contract §9: a library can pass the identity
 * reads (`user_version`, the `snapshot` row) while a page header deeper in
 * the file is corrupt, so a candidate is only bound after `quick_check`
 * passes. Full structural verification still runs on installs.
 */
function quickCheck(path: string): void {
  const db = new Database(path, { readonly: true });
  try {
    let report: string[];
    try {
      report = db
        .query<{ quick_check: string }, []>("pragma quick_check")
        .all()
        .map((row) => row.quick_check);
    } catch (err) {
      // A damaged library can make the pragma itself throw; keep the reason.
      throw Error(
        `数据库完整性检查（quick_check）未通过（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
    // The pragma reports page damage across several rows instead of only
    // "ok"; every row is part of the diagnosis, so all of them go into the
    // reason.
    if (report.length !== 1 || report[0] !== "ok")
      throw Error(
        `数据库完整性检查（quick_check）未通过（${report.join("；")}）`,
      );
  } finally {
    db.close();
  }
}

/** Install the package of a local directory the operator vouches for. */
export function localPackage(folder: string): PreparePackage {
  return async () => {
    for (const name of PACKAGE_FILES) {
      await access(join(folder, name)).catch((err: NodeJS.ErrnoException) => {
        throw Error(`数据包目录缺少 ${name}（${err.code ?? err.message}）`);
      });
    }
    return folder;
  };
}

export class GenerationStore {
  readonly home: string;
  private readonly paths: StorePaths;
  private readonly options: WriterOptions;

  constructor(home: string, options: WriterOptions = {}) {
    this.home = home;
    this.paths = storePaths(home);
    this.options = options;
  }

  /** Create the directory layout. Safe to call repeatedly, and harmless when read-only. */
  async open(): Promise<void> {
    await ensureLayout(this.paths);
  }

  /** Every complete generation, newest install first. */
  async list(): Promise<GenerationInfo[]> {
    return listGenerations(this.paths);
  }

  /** The two pointer values as stored, whether or not their generations exist. */
  async pointers(): Promise<{
    current: string | null;
    previous: string | null;
  }> {
    return {
      current: await readPointer(this.paths, "current"),
      previous: await readPointer(this.paths, "previous"),
    };
  }

  /** The generation `current` names, when it is complete. */
  async current(): Promise<GenerationInfo | null> {
    const id = await readPointer(this.paths, "current");
    return id ? readGeneration(generationPath(this.paths, id)) : null;
  }

  /**
   * The generation to start from: `current` if its database is still intact,
   * otherwise `previous`, otherwise the newest other one. A candidate is used
   * only after its identity and a `quick_check` pass; an install that this
   * process just verified passes `verifiedSnapshot` so its generation is not
   * checked a second time.
   */
  async resolve(
    options: { verifiedSnapshot?: string } = {},
  ): Promise<Resolution> {
    const current = await readPointer(this.paths, "current");
    const previous = await readPointer(this.paths, "previous");
    const order = [
      current,
      previous,
      ...(await this.list()).map((g) => g.snapshot),
    ].filter((id, i, all): id is string => !!id && all.indexOf(id) === i);
    const rejected: Record<string, string> = {};
    for (const snapshot of order) {
      const info = await readGeneration(generationPath(this.paths, snapshot));
      if (!info) {
        rejected[snapshot] = "目录不完整";
        continue;
      }
      try {
        checkDatabaseIdentity(info.databasePath, info.snapshot);
        if (info.snapshot !== options.verifiedSnapshot) {
          quickCheck(info.databasePath);
        }
      } catch (err) {
        rejected[snapshot] = err instanceof Error ? err.message : String(err);
        continue;
      }
      return {
        info,
        fellBackFrom: snapshot === current ? null : current,
        rejected,
      };
    }
    return { info: null, fellBackFrom: current, rejected };
  }

  /**
   * Install one candidate under the single-writer lock. `prepare` fills the
   * staging area and returns the package directory; nothing changes for
   * readers unless verification succeeds.
   */
  async install(prepare: PreparePackage): Promise<InstallOutcome> {
    return installCandidate(this.home, prepare, this.options);
  }

  /**
   * Drop generations that are neither current, previous, in `keep` nor being
   * read, once they have been out of use for a day.
   */
  async prune(keep: readonly string[] = []): Promise<string[]> {
    return pruneGenerations(this.home, keep, this.options);
  }

  /**
   * Prune with the generation an `EF_STORY_PIN` tag kept as well; `null`
   * keeps nothing beyond the pointers and the live leases.
   */
  async pruneForPin(pin: string | null): Promise<string[]> {
    const keep = pin
      ? (await this.list())
          .filter((g) => g.tag === pin)
          .map((g) => g.snapshot)
      : [];
    return this.prune(keep);
  }

  /** Full structural verification of one installed generation. */
  async verify(snapshot?: string): Promise<GenerationInfo> {
    const info = snapshot
      ? await readGeneration(generationPath(this.paths, snapshot))
      : await this.current();
    if (!info) throw Error("没有可验证的文本快照代际");
    await verifyGeneration(info);
    return info;
  }

  /** Hold a generation so that pruning leaves it alone while it is read. */
  async lease(info: GenerationInfo): Promise<() => Promise<void>> {
    return acquireLease(info.dir);
  }
}
