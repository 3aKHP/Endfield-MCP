/**
 * On-disk layout of a generation store, and the small read and write
 * primitives every store operation shares. Every write that a reader could
 * observe is an atomic rename.
 *
 *   home/current                      snapshot id of the generation to start from
 *   home/previous                     snapshot id kept for rollback
 *   home/generations/<snapshot>/      one directory per generation (see generation.ts)
 *   home/staging/<id>/                work area of one install, never visible as a generation
 *   home/lock/                        single-writer lock (see lock.ts)
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  StoreKindMismatchError,
  assertStoreKind,
} from "../artwork/storeKind.js";
import { withFsRetry } from "./fsRetry.js";
import { readGeneration, type GenerationInfo } from "./generation.js";

const READONLY_ERRNOS = new Set(["EROFS", "EACCES", "EPERM"]);

export interface StorePaths {
  home: string;
  generations: string;
  staging: string;
}

export type PointerName = "current" | "previous";

export function storePaths(home: string): StorePaths {
  return {
    home,
    generations: join(home, "generations"),
    staging: join(home, "staging"),
  };
}

export function generationPath(paths: StorePaths, snapshot: string): string {
  return join(paths.generations, snapshot);
}

/**
 * Create the directory layout. Safe to call repeatedly, and never fails on a
 * store that is only read (for example one prepared by an operator on a
 * read-only volume): a write that needs a missing directory fails later.
 */
export async function ensureLayout(paths: StorePaths): Promise<void> {
  try {
    await assertStoreKind(paths.home, "story", {
      create: true,
      allowLegacyStory: true,
    });
  } catch (err) {
    if (err instanceof StoreKindMismatchError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (!code || !READONLY_ERRNOS.has(code)) throw err;
  }
  for (const dir of [paths.home, paths.generations, paths.staging]) {
    await mkdir(dir, { recursive: true }).catch(() => undefined);
  }
}

/** The snapshot id a pointer names, or `null` when it is absent or unreadable. */
export async function readPointer(
  paths: StorePaths,
  name: PointerName,
): Promise<string | null> {
  try {
    const value = (await readFile(join(paths.home, name), "utf8")).trim();
    return /^[a-f0-9]{64}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

export async function writePointer(
  paths: StorePaths,
  name: PointerName,
  snapshot: string,
): Promise<void> {
  const path = join(paths.home, name);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${snapshot}\n`);
  await withFsRetry(() => rename(temporary, path));
}

/** Every complete generation, newest install first. Incomplete directories are skipped. */
export async function listGenerations(
  paths: StorePaths,
): Promise<GenerationInfo[]> {
  const names = (await readdir(paths.generations).catch(() => [] as string[])).filter(
    (n) => !n.startsWith("."),
  );
  const found = await Promise.all(
    names.map((n) => readGeneration(generationPath(paths, n))),
  );
  return found
    .filter((g): g is GenerationInfo => g !== null)
    .sort(
      (a, b) =>
        b.installedAt - a.installedAt || a.snapshot.localeCompare(b.snapshot),
    );
}
