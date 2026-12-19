/**
 * Live smoke of the published text snapshot path.
 *
 * One-shot probe through the production release client and generation store
 * — exactly the code `story install` and `story update` run: discover the
 * newest published `reading-<resource version>-r<N>` release of the pinned
 * repository, download and verify its three files, install them into a
 * temporary store, then run `scripts/smoke-stdio.ts` against that store.
 *
 * Usage (from the package directory):
 *   bun run scripts/smoke-sync.ts
 *
 * Manual only and never part of `bun test`: the only network it touches is
 * the GitHub API and the release assets of the pinned repository. The
 * temporary store lives under the system temporary directory — never the
 * user's own store and never the default location — and is removed again.
 * Until the first text snapshot is published, discovery legitimately finds
 * nothing: the script then reports what it looked for and exits non-zero.
 * `EF_BIN` names the executable under test, default the built
 * `dist/server.js`. Tests cover the same steps offline with an injected
 * fetcher (`runSyncSmoke`).
 */

import assert from "node:assert/strict";
import { accessSync, constants, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "../src/reading/fsRetry.js";
import { FIRST_RELEASE } from "../src/reading/anchor.js";
import { GenerationStore } from "../src/reading/store.js";
import { update } from "../src/reading/updater.js";

const pkgDir = join(import.meta.dir, "..");

/** Upper bound for discovery, download, verification and installation. */
const TIMEOUT_MS = 15 * 60_000;

export interface SyncSmokeOptions {
  repo: string;
  /** Store home to install into; the caller owns its lifetime. */
  home: string;
  /** Executable the stdio smoke runs against. */
  entry: string;
  token?: string | null;
  timeoutMs?: number;
  /** Fetch implementation; tests inject a stub so no test reaches the network. */
  fetcher?: typeof fetch;
  /** Tests skip the stdio leg, whose assertions need a real snapshot. */
  skipSmoke?: boolean;
}

export interface SyncSmokeResult {
  chosen: string | null;
  skipped: Array<{ tag: string; reason: string }>;
  installed: { tag: string; snapshot: string; bytes: number } | null;
  /** The stdio smoke against the installed store. */
  smoke: { code: number; output: string } | null;
}

/** The ambient environment without any `EF_*` setting of this machine. */
const cleanEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) => !key.startsWith("EF_") && value !== undefined,
    ),
  ) as Record<string, string>;

/**
 * Discover, download, verify and install the newest published snapshot into
 * `options.home`, then run the stdio smoke against it.
 */
export async function runSyncSmoke(
  options: SyncSmokeOptions,
): Promise<SyncSmokeResult> {
  const store = new GenerationStore(options.home);
  await store.open();
  const result = await update(store, {
    repo: options.repo,
    token: options.token ?? null,
    fetcher: options.fetcher,
    signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
  });
  if (!result.chosen || !result.installed) {
    return {
      chosen: null,
      skipped: result.skipped,
      installed: null,
      smoke: null,
    };
  }
  if (options.skipSmoke) {
    return {
      chosen: result.chosen.tag,
      skipped: result.skipped,
      installed: {
        tag: result.installed.tag,
        snapshot: result.installed.snapshot,
        bytes: result.installed.manifest.database.bytes,
      },
      smoke: null,
    };
  }
  const proc = Bun.spawn(["bun", "run", "scripts/smoke-stdio.ts"], {
    cwd: pkgDir,
    env: {
      ...cleanEnv(),
      EF_BIN: options.entry,
      EF_STORY_HOME: options.home,
      EF_STORY_AUTO_INSTALL: "0",
      EF_STORY_UPDATE_HOURS: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return {
    chosen: result.chosen.tag,
    skipped: result.skipped,
    installed: {
      tag: result.installed.tag,
      snapshot: result.installed.snapshot,
      bytes: result.installed.manifest.database.bytes,
    },
    smoke: { code, output: (stdout + stderr).trim() },
  };
}

// --- script entry -----------------------------------------------------------

async function main(): Promise<void> {
  const entry = process.env.EF_BIN ?? join(pkgDir, "dist", "server.js");
  // The entry point is executed through its shebang, so it must be executable.
  accessSync(entry, constants.X_OK);

  const home = mkdtempSync(join(tmpdir(), "ef-smoke-sync-"));
  try {
    const started = performance.now();
    const result = await runSyncSmoke({
      repo: FIRST_RELEASE.repo,
      home,
      entry,
      token: process.env.GITHUB_TOKEN ?? null,
    });
    const seconds = Math.round((performance.now() - started) / 100) / 10;
    if (!result.chosen) {
      console.error(
        `smoke-sync: no published text snapshot found — looked for reading-<资源版本>-r<N> releases of ${FIRST_RELEASE.repo}`,
      );
      for (const { tag, reason } of result.skipped)
        console.error(`  skipped ${tag}: ${reason}`);
      process.exitCode = 2;
      return;
    }
    assert(result.installed, "a chosen release must install");
    assert.equal(
      result.smoke?.code,
      0,
      `stdio smoke failed:\n${result.smoke?.output}`,
    );
    console.log(
      `sync OK: ${result.installed.tag} (snapshot ${result.installed.snapshot.slice(0, 12)}, ${Math.round(result.installed.bytes / 2 ** 20)} MiB) in ${seconds}s`,
    );
    console.log(
      `stdio smoke through ${entry}: ${result.smoke.output.split("\n").at(-1)}`,
    );
  } finally {
    await removeScratch(home);
  }
}

if (import.meta.main) await main();
