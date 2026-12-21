/**
 * `endfield-mcp artwork <command>` — explicit management of the local artwork
 * asset store (`status`, `sync`, `import`, `rollback`, `export`, `verify`,
 * `prune`, `help`). Enforces strict store-path isolation, per-subcommand flag
 * validation, safe export destinations, and rich JSON `status` reporting.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadArtworkConfig, loadStoryConfig, type StoryConfig } from "../config.js";
import { GenerationStore } from "../reading/store.js";
import { assertDistinctStorePaths, assertStoreKind } from "../store/storeKind.js";
import {
  ARTWORK_CLI_USAGE,
  CliUsageError,
  parseArtworkCliArgs,
  type ParsedArtworkArgs,
} from "./cliArgs.js";
import {
  evaluatePairingStatus,
  type PairingStatus,
  type ReadingProvenanceInfo,
} from "./pairing.js";
import { pruneArtworkStore } from "./prune.js";
import {
  exportArtworkFromStore,
  loadInstalledGeneration,
  measureArtworkDiskUsage,
  readArtworkState,
  rollbackArtworkStore,
  verifyArtworkStore,
} from "./store.js";
import { importArtwork, syncArtwork } from "./sync.js";

export interface ArtworkCliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface ArtworkCliRunOptions {
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
}

const DEFAULT_IO: ArtworkCliIo = {
  stdout: (text) => void process.stdout.write(`${text}\n`),
  stderr: (text) => void process.stderr.write(`${text}\n`),
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function resolveCanonicalPath(target: string): Promise<string> {
  let current = resolve(target);
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = dirname(current);
      if (parent === current) {
        return suffix.length > 0 ? join(current, ...suffix.reverse()) : current;
      }
      suffix.push(basename(current));
      current = parent;
    }
  }
}

function isOutside(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
}

/** Reject `--out` targets resolving inside `artworkHome` or `storyHome` (or pointing at an existing dir/symlink). */
async function assertSafeExportPath(
  outPath: string,
  protectedRoots: ReadonlyArray<{ path: string; label: string }>,
): Promise<void> {
  const resolvedOut = resolve(outPath);
  const existing = await lstat(resolvedOut).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (existing?.isSymbolicLink()) {
    throw new Error(`导出路径不能为符号链接：${outPath}`);
  }
  if (existing?.isDirectory()) {
    throw new Error(`导出路径不能为已存在的目录：${outPath}`);
  }

  let realOut = await resolveCanonicalPath(resolvedOut);
  if (process.platform === "win32") realOut = realOut.toLowerCase();

  for (const root of protectedRoots) {
    let realRoot = await resolveCanonicalPath(root.path);
    if (process.platform === "win32") realRoot = realRoot.toLowerCase();
    const rel = relative(realRoot, realOut);
    if (rel === "" || !isOutside(rel)) {
      throw new Error(`导出路径不能位于${root.label}目录内部，已拒绝写入：${outPath}`);
    }
  }
}

async function readStoryProvenance(storyCfg: StoryConfig): Promise<ReadingProvenanceInfo | null> {
  if (storyCfg.explicitDatabase) {
    let db: Database | null = null;
    try {
      db = new Database(storyCfg.explicitDatabase, { readonly: true });
      const snapRow = db.query<{ id: string }, []>("select id from snapshot limit 1").get();
      if (!snapRow?.id) return null;
      const provRow = db.query<{ indexes: string }, []>("select indexes from provenance limit 1").get();
      let indexes: Record<string, string> | null = null;
      if (provRow?.indexes) {
        const parsed: unknown = JSON.parse(provRow.indexes);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          indexes = {};
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === "string") indexes[k] = v;
          }
        }
      }
      return { snapshot: snapRow.id, indexes };
    } catch {
      return null;
    } finally {
      db?.close();
    }
  }
  if (!existsSync(storyCfg.home)) return null;
  try {
    const store = new GenerationStore(storyCfg.home);
    const current = await store.current();
    if (!current) return null;
    return {
      snapshot: current.snapshot,
      indexes: current.manifest.inputs.indexes,
    };
  } catch {
    return null;
  }
}

async function cmdStatus(io: ArtworkCliIo, env?: Record<string, string | undefined>): Promise<number> {
  const cfg = loadArtworkConfig(env);
  const storyCfg = loadStoryConfig(env);
  await assertDistinctStorePaths(storyCfg.home, cfg.home);

  const exists = existsSync(cfg.home);
  if (exists) {
    await assertStoreKind(cfg.home, "artwork", { create: false });
  }
  const state = exists ? await readArtworkState(cfg.home) : null;
  const currentGen = state?.current ? await loadInstalledGeneration(cfg.home, state.current) : null;
  const usage = exists
    ? await measureArtworkDiskUsage(cfg.home)
    : {
        protectedSyncBytes: 0,
        rollbackAndLeaseBytes: 0,
        evictableCacheBytes: 0,
        totalObjectsBytes: 0,
        activeLeaseCount: 0,
      };
  const storyProv = await readStoryProvenance(storyCfg);

  let pairingStatus: PairingStatus | "no_story_snapshot" | "uninstalled";
  if (!currentGen) {
    pairingStatus = "uninstalled";
  } else if (!storyProv) {
    pairingStatus = "no_story_snapshot";
  } else {
    pairingStatus = evaluatePairingStatus(currentGen, storyProv);
  }

  const report = {
    state: currentGen ? "ready" : "uninstalled",
    mode: cfg.mode,
    home: cfg.home,
    storyHome: storyCfg.home,
    current: currentGen
      ? {
          dirName: currentGen.dirName,
          tag: currentGen.tag,
          generation: currentGen.generation,
          syncedScopes: currentGen.synced.entries.map((e) => `${e.group}:${e.variant}`),
        }
      : null,
    previous: state?.previous ?? null,
    pin: {
      effective: cfg.pin ?? state?.pin ?? null,
      persisted: state?.pin ?? null,
      env: cfg.pin,
    },
    subscriptions: state?.subscriptions ?? {
      groups: cfg.groups,
      includeOriginal: cfg.includeOriginal,
    },
    pairingStatus,
    storySnapshot: storyProv?.snapshot ?? null,
    disk: {
      protectedSyncBytes: usage.protectedSyncBytes,
      rollbackAndLeaseBytes: usage.rollbackAndLeaseBytes,
      evictableCacheBytes: usage.evictableCacheBytes,
      totalObjectsBytes: usage.totalObjectsBytes,
      cacheMaxBytes: cfg.cacheMaxBytes,
      activeLeaseCount: usage.activeLeaseCount,
    },
  };
  io.stdout(JSON.stringify(report, null, 2));
  return 0;
}

function formatSyncOutcome(verb: string, outcome: Awaited<ReturnType<typeof syncArtwork>>): string {
  const scopeText = outcome.syncedScopes.map((s) => `${s.group}:${s.variant}`).join(", ");
  return [
    `${verb}完成：${outcome.tag}（代际 ${outcome.generation.slice(0, 12)}）`,
    `  代际目录：${outcome.dirName}`,
    `  下载分片：${outcome.downloadedParts} 个（${formatBytes(outcome.downloadedBytes)}）`,
    `  对象变更：新写入 ${outcome.objectsWritten} 个，复用 CAS ${outcome.objectsReusedFromCas} 个`,
    `  已同步范围：${scopeText || "无"}`,
  ].join("\n");
}

async function cmdSync(
  opts: ParsedArtworkArgs,
  io: ArtworkCliIo,
  run: ArtworkCliRunOptions,
): Promise<number> {
  const artworkCfg = loadArtworkConfig(run.env);
  const storyCfg = loadStoryConfig(run.env);
  await assertDistinctStorePaths(storyCfg.home, artworkCfg.home);

  const existing = existsSync(artworkCfg.home)
    ? await readArtworkState(artworkCfg.home).catch(() => null)
    : null;
  const groups = opts.groups ?? (!existing ? artworkCfg.groups : undefined);
  const includeOriginal = opts.original
    ? true
    : !existing && artworkCfg.includeOriginal
      ? true
      : undefined;

  const outcome = await syncArtwork(artworkCfg.home, {
    repo: opts.repo,
    storyHome: storyCfg.home,
    groups,
    replaceGroups: opts.replaceGroups,
    includeOriginal,
    pin: opts.pin,
    unpin: opts.unpin,
    envPin: artworkCfg.pin,
    timeoutMinutes: opts.timeoutMinutes,
    releaseClient: {
      token: artworkCfg.githubToken ?? storyCfg.githubToken,
      fetcher: run.fetcher,
    },
  });
  io.stdout(formatSyncOutcome("同步", outcome));
  return 0;
}

async function cmdImport(
  localDir: string,
  opts: ParsedArtworkArgs,
  io: ArtworkCliIo,
  run: ArtworkCliRunOptions,
): Promise<number> {
  const artworkCfg = loadArtworkConfig(run.env);
  const storyCfg = loadStoryConfig(run.env);
  await assertDistinctStorePaths(storyCfg.home, artworkCfg.home);

  const existing = existsSync(artworkCfg.home)
    ? await readArtworkState(artworkCfg.home).catch(() => null)
    : null;
  const groups = opts.groups ?? (!existing ? artworkCfg.groups : undefined);
  const includeOriginal = opts.original
    ? true
    : !existing && artworkCfg.includeOriginal
      ? true
      : undefined;

  const outcome = await importArtwork(artworkCfg.home, localDir, {
    storyHome: storyCfg.home,
    groups,
    replaceGroups: opts.replaceGroups,
    includeOriginal,
    envPin: artworkCfg.pin,
  });
  io.stdout(formatSyncOutcome("导入", outcome));
  return 0;
}

async function cmdRollback(io: ArtworkCliIo, env?: Record<string, string | undefined>): Promise<number> {
  const cfg = loadArtworkConfig(env);
  const storyCfg = loadStoryConfig(env);
  await assertDistinctStorePaths(storyCfg.home, cfg.home);
  const next = await rollbackArtworkStore(cfg.home, { storyHome: storyCfg.home });
  io.stdout(
    [
      `回退完成：当前代际已切换为 ${next.current ?? "无"}`,
      `  上一代际：${next.previous ?? "无"}`,
    ].join("\n"),
  );
  return 0;
}

async function cmdExport(
  artworkId: string,
  opts: ParsedArtworkArgs,
  io: ArtworkCliIo,
  env?: Record<string, string | undefined>,
): Promise<number> {
  const cfg = loadArtworkConfig(env);
  const storyCfg = loadStoryConfig(env);
  await assertDistinctStorePaths(storyCfg.home, cfg.home);
  await assertSafeExportPath(opts.out!, [
    { path: cfg.home, label: "图片资产存储" },
    { path: storyCfg.home, label: "文本快照存储" },
  ]);

  await assertStoreKind(cfg.home, "artwork", { create: false, requireExisting: true });
  const state = await readArtworkState(cfg.home);
  if (!state?.current) {
    throw new Error("当前没有已激活的图片资产代际，无法导出");
  }
  const gen = await loadInstalledGeneration(cfg.home, state.current);
  if (!gen) {
    throw new Error(`当前图片资产代际 ${state.current} 不完整或校验失败，无法导出`);
  }
  const art = gen.index.artworks.find((a) => a.id === artworkId);
  if (!art) {
    throw new Error(`当前代际中未找到作品「${artworkId}」`);
  }
  const variant = opts.variant ?? "original";
  const syncedScopeKeys = new Set(gen.synced.entries.map((e) => `${e.group}:${e.variant}`));
  if (!syncedScopeKeys.has(`${art.group}:${variant}`)) {
    throw new Error(
      `作品「${artworkId}」所属范围（${art.group}:${variant}）不在当前代际已同步清单中，无法导出`,
    );
  }

  const result = await exportArtworkFromStore(cfg.home, artworkId, opts.out!, variant);
  io.stdout(
    [
      `导出完成：${result.artworkId}（${result.variant}）`,
      `  输出路径：${result.outPath}`,
      `  体积与摘要：${formatBytes(result.bytes)}，SHA-256 ${result.sha256.slice(0, 16)}…`,
    ].join("\n"),
  );
  return 0;
}

async function cmdVerify(
  opts: ParsedArtworkArgs,
  io: ArtworkCliIo,
  env?: Record<string, string | undefined>,
): Promise<number> {
  const cfg = loadArtworkConfig(env);
  const storyCfg = loadStoryConfig(env);
  await assertDistinctStorePaths(storyCfg.home, cfg.home);
  const result = await verifyArtworkStore(cfg.home, { deep: opts.deep });
  io.stdout(
    [
      `校验通过：${result.tag}（${result.dirName}）`,
      `  校验模式：${result.deep ? "深度（全量 SHA-256 与魔数）" : "快速（元数据与对象存在性）"}`,
      `  已核验对象：${result.checkedObjects} 个`,
    ].join("\n"),
  );
  return 0;
}

async function cmdPrune(
  opts: ParsedArtworkArgs,
  io: ArtworkCliIo,
  env?: Record<string, string | undefined>,
): Promise<number> {
  const cfg = loadArtworkConfig(env);
  const storyCfg = loadStoryConfig(env);
  await assertDistinctStorePaths(storyCfg.home, cfg.home);
  const result = await pruneArtworkStore(cfg.home, {
    dryRun: opts.dryRun,
    envPin: cfg.pin,
    storyHome: storyCfg.home,
  });
  if (result.aborted) {
    io.stderr(`清理已安全中止：${result.abortReason ?? "未知原因"}`);
    return 1;
  }
  const prefix = result.dryRun ? "清理预演（未删除文件）" : "清理完成";
  io.stdout(
    [
      `${prefix}：回收 ${result.removedGenerations.length} 个代际、${result.removedObjects} 个孤立对象`,
      `  释放空间：${formatBytes(result.reclaimedBytes)}`,
      `  隔离区待重试项：${result.quarantinedRemaining} 个`,
    ].join("\n"),
  );
  return 0;
}

/** Run one `endfield-mcp artwork <command>` invocation; returns the process exit code. */
export async function runArtworkCommand(
  argv: readonly string[],
  io: ArtworkCliIo = DEFAULT_IO,
  run: ArtworkCliRunOptions = {},
): Promise<number> {
  let opts: ParsedArtworkArgs;
  try {
    opts = parseArtworkCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(err instanceof CliUsageError ? `${message}\n${ARTWORK_CLI_USAGE}` : message);
    return 2;
  }

  if (opts.help || opts.command === "help") {
    io.stdout(ARTWORK_CLI_USAGE);
    return 0;
  }
  if (!opts.command) {
    io.stdout(ARTWORK_CLI_USAGE);
    return 2;
  }

  try {
    if (opts.command === "status") return await cmdStatus(io, run.env);
    if (opts.command === "sync") return await cmdSync(opts, io, run);
    if (opts.command === "import") return await cmdImport(opts.positional[0]!, opts, io, run);
    if (opts.command === "rollback") return await cmdRollback(io, run.env);
    if (opts.command === "export") return await cmdExport(opts.positional[0]!, opts, io, run.env);
    if (opts.command === "verify") return await cmdVerify(opts, io, run.env);
    if (opts.command === "prune") return await cmdPrune(opts, io, run.env);

    io.stderr(`未知子命令：${opts.command}\n${ARTWORK_CLI_USAGE}`);
    return 2;
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
