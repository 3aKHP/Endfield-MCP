/**
 * `endfield-mcp artwork <command>` — explicit management of the local artwork
 * asset store (`status`, `sync`, `import`, `rollback`, `export`, `verify`,
 * `prune`, `help`). Prints concise Chinese output to stdout and errors to stderr.
 */
import { existsSync } from "node:fs";
import { loadArtworkConfig, loadStoryConfig } from "../config.js";
import { ARTWORK_VARIANTS, type ArtworkVariantName } from "./contract.js";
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

const USAGE = [
  "用法：endfield-mcp artwork <命令> [选项]",
  "  status                                    查看图片资产代际、订阅、空间分账与租约状态",
  "  sync [--groups g1,g2] [--replace-groups]  从 GitHub Releases 同步图片资产",
  "       [--original] [--pin <tag> | --unpin] [--repo <owner/repo>]",
  "  import <本地目录> [--groups g1,g2]        零网络导入本地图片资产包",
  "       [--replace-groups] [--original]",
  "  rollback                                  将当前图片代际回退至上一代",
  "  export <artwork_id> --out <路径>          校验并导出单张图片到本地文件",
  "       [--variant original|large|preview]",
  "  verify [--deep]                           校验清单、索引与已同步对象完整性",
  "  prune [--dry-run]                         安全回收过期代际与孤立对象",
  "  help                                      显示本帮助信息",
].join("\n");

interface ParsedArgs {
  positional: string[];
  help: boolean;
  groups?: string[];
  replaceGroups: boolean;
  original: boolean;
  pin?: string;
  unpin: boolean;
  out?: string;
  variant?: ArtworkVariantName;
  deep: boolean;
  dryRun: boolean;
  repo?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const out: ParsedArgs = {
    positional: [],
    help: false,
    replaceGroups: false,
    original: false,
    unpin: false,
    deep: false,
    dryRun: false,
  };

  const requireValue = (flag: string, idx: number): string => {
    const val = argv[idx];
    if (!val || val.startsWith("-")) {
      throw new Error(`选项 ${flag} 缺少参数值`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--groups") {
      const raw = requireValue(arg, ++i);
      const parsed = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parsed.length === 0) throw new Error("--groups 不能为空");
      out.groups = parsed;
    } else if (arg === "--replace-groups") {
      out.replaceGroups = true;
    } else if (arg === "--original") {
      out.original = true;
    } else if (arg === "--pin") {
      out.pin = requireValue(arg, ++i);
    } else if (arg === "--unpin") {
      out.unpin = true;
    } else if (arg === "--out") {
      out.out = requireValue(arg, ++i);
    } else if (arg === "--variant") {
      const val = requireValue(arg, ++i);
      if (!(ARTWORK_VARIANTS as readonly string[]).includes(val)) {
        throw new Error(`--variant 必须是 original、large 或 preview，收到：${val}`);
      }
      out.variant = val as ArtworkVariantName;
    } else if (arg === "--deep") {
      out.deep = true;
    } else if (arg === "--dry-run") {
      out.dryRun = true;
    } else if (arg === "--repo") {
      out.repo = requireValue(arg, ++i);
    } else if (arg.startsWith("-")) {
      throw new Error(`未知选项：${arg}`);
    } else {
      out.positional.push(arg);
    }
  }

  if (out.pin && out.unpin) {
    throw new Error("--pin 与 --unpin 不能同时使用");
  }
  return out;
}

async function cmdStatus(io: ArtworkCliIo, env?: Record<string, string | undefined>): Promise<number> {
  const cfg = loadArtworkConfig(env);
  const exists = existsSync(cfg.home);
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

  const lines = [
    `图片资产存储状态：${currentGen ? "就绪" : "未安装"}`,
    `  运行模式：${cfg.mode}`,
    `  存储目录：${cfg.home}`,
    `  当前代际：${currentGen ? `${currentGen.tag} (${currentGen.generation.slice(0, 12)})` : "无"}`,
    `  上一代际：${state?.previous ?? "无"}`,
    `  锁定标签：${cfg.pin ? `${cfg.pin}（来自 EF_ARTWORK_PIN）` : (state?.pin ?? "无")}`,
    `  订阅分组：${(state?.subscriptions.groups ?? cfg.groups).join(", ")}（原图：${(state?.subscriptions.includeOriginal ?? cfg.includeOriginal) ? "开启" : "关闭"}）`,
    `  受保护同步容量：${formatBytes(usage.protectedSyncBytes)}`,
    `  回滚与租约额外容量：${formatBytes(usage.rollbackAndLeaseBytes)}`,
    `  可淘汰缓存与孤立对象：${formatBytes(usage.evictableCacheBytes)}（预算上限 ${cfg.cacheMb} MiB）`,
    `  对象仓总占用：${formatBytes(usage.totalObjectsBytes)}`,
    `  活跃读租约数：${usage.activeLeaseCount}`,
  ];
  io.stdout(lines.join("\n"));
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
  opts: ParsedArgs,
  io: ArtworkCliIo,
  run: ArtworkCliRunOptions,
): Promise<number> {
  const artworkCfg = loadArtworkConfig(run.env);
  const storyCfg = loadStoryConfig(run.env);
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
    releaseClient: {
      token: artworkCfg.githubToken,
      fetcher: run.fetcher,
    },
  });
  io.stdout(formatSyncOutcome("同步", outcome));
  return 0;
}

async function cmdImport(
  localDir: string | undefined,
  opts: ParsedArgs,
  io: ArtworkCliIo,
  run: ArtworkCliRunOptions,
): Promise<number> {
  if (!localDir) {
    io.stderr("import 命令缺少 <本地目录> 参数\n" + USAGE);
    return 2;
  }
  const artworkCfg = loadArtworkConfig(run.env);
  const storyCfg = loadStoryConfig(run.env);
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
  const next = await rollbackArtworkStore(cfg.home);
  io.stdout(
    [
      `回退完成：当前代际已切换为 ${next.current ?? "无"}`,
      `  上一代际：${next.previous ?? "无"}`,
    ].join("\n"),
  );
  return 0;
}

async function cmdExport(
  artworkId: string | undefined,
  opts: ParsedArgs,
  io: ArtworkCliIo,
  env?: Record<string, string | undefined>,
): Promise<number> {
  if (!artworkId || !opts.out) {
    io.stderr("export 命令必须提供 <artwork_id> 与 --out <路径>\n" + USAGE);
    return 2;
  }
  const cfg = loadArtworkConfig(env);
  const result = await exportArtworkFromStore(
    cfg.home,
    artworkId,
    opts.out,
    opts.variant ?? "original",
  );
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
  opts: ParsedArgs,
  io: ArtworkCliIo,
  env?: Record<string, string | undefined>,
): Promise<number> {
  const cfg = loadArtworkConfig(env);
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
  opts: ParsedArgs,
  io: ArtworkCliIo,
  env?: Record<string, string | undefined>,
): Promise<number> {
  const cfg = loadArtworkConfig(env);
  const result = await pruneArtworkStore(cfg.home, { dryRun: opts.dryRun });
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
  let opts: ParsedArgs;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }

  const [command, argument] = opts.positional;
  if (opts.help || command === "help") {
    io.stdout(USAGE);
    return 0;
  }
  if (!command) {
    io.stdout(USAGE);
    return 2;
  }

  try {
    if (command === "status") return await cmdStatus(io, run.env);
    if (command === "sync") return await cmdSync(opts, io, run);
    if (command === "import") return await cmdImport(argument, opts, io, run);
    if (command === "rollback") return await cmdRollback(io, run.env);
    if (command === "export") return await cmdExport(argument, opts, io, run.env);
    if (command === "verify") return await cmdVerify(opts, io, run.env);
    if (command === "prune") return await cmdPrune(opts, io, run.env);

    io.stderr(`未知子命令：${command}\n${USAGE}`);
    return 2;
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
