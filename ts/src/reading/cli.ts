/**
 * `endfield-mcp story <command>` — explicit control over the text snapshot.
 *
 * These commands print one JSON document to stdout and exit with 0 on
 * success. Diagnostics go to stderr. The server itself never runs here.
 *
 *   status              what is installed, what is pinned, where things live
 *   install             make sure a generation exists (first install rules)
 *   update              look for a newer allowed generation and install it
 *   import <dir>        install a three-file package the operator vouches for
 *   verify              re-run the full structural verification
 *
 * `--timeout <minutes>` bounds `install` and `update`.
 */

import { resolve } from "node:path";
import { defaultArtworkHome, loadStoryConfig } from "../config.js";
import { assertDistinctStorePaths } from "../store/storeKind.js";
import { FIRST_RELEASE, anchorReady } from "./anchor.js";
import { parseReadingTag, tagForManifest } from "./discovery.js";
import { inspectDatabase } from "./generation.js";
import { readManifest } from "./install.js";
import {
  FIRST_INSTALL_TIMEOUT_MS,
  pruneAfterInstall,
  startReading,
} from "./runtime.js";
import { GenerationStore, localPackage } from "./store.js";
import { update } from "./updater.js";

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

const USAGE = [
  "用法：endfield-mcp story <命令>",
  "  status                    查看已安装的文本快照代际与配置",
  "  install [--timeout 分钟]  确保已安装一代文本快照",
  "  update [--timeout 分钟]   检查并安装更新的可用代际（重启后生效）",
  "  import <数据包目录>       导入受信任的三件套（endfield.sqlite.*）",
  "  verify                    对当前代际重新执行完整结构校验",
].join("\n");

const MINUTE = 60_000;

interface Options {
  timeoutMs?: number;
  positional: string[];
}

function parse(args: string[]): Options {
  const out: Options = { positional: [] };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--timeout") {
      const minutes = Number(args[++i]);
      if (!(minutes > 0) || !Number.isFinite(minutes))
        throw Error("--timeout 需要一个大于 0 的分钟数");
      out.timeoutMs = minutes * MINUTE;
    } else if (args[i] === "--help" || args[i] === "-h")
      out.positional.push("help");
    else if (args[i]?.startsWith("-")) throw Error(`未知选项 ${args[i]}`);
    else out.positional.push(args[i]!);
  }
  return out;
}

const emit = (io: CliIo, value: unknown) =>
  io.stdout(JSON.stringify(value, null, 2));

function resolveArtworkHomeForGuard(
  env: Record<string, string | undefined> = process.env,
): string {
  return resolve(env["EF_ARTWORK_HOME"]?.trim() || defaultArtworkHome(env));
}

async function status(io: CliIo): Promise<number> {
  const config = loadStoryConfig();
  const report: Record<string, unknown> = {
    mode: config.explicitDatabase ? "explicit" : "store",
    home: config.home,
    pin: config.pin,
    releaseRepository: FIRST_RELEASE.repo,
    anchor: { tag: FIRST_RELEASE.tag, ready: anchorReady() },
    update: { hours: config.updateHours, enabled: config.updateHours > 0 },
    autoInstall: config.autoInstall,
  };
  if (config.explicitDatabase) {
    try {
      const { snapshot, missing } = inspectDatabase(config.explicitDatabase);
      report.database = config.explicitDatabase;
      report.snapshot = snapshot;
      report.state = missing.length ? "unavailable" : "ready";
      if (missing.length) report.reason = `缺少数据表 ${missing.join("、")}`;
    } catch (err) {
      report.state = "unavailable";
      report.reason = err instanceof Error ? err.message : String(err);
    }
    emit(io, report);
    return 0;
  }
  const store = new GenerationStore(config.home);
  const current = await store.current();
  const generations = await store.list();
  const { previous } = await store.pointers();
  Object.assign(report, {
    state: current ? "ready" : "unavailable",
    current: current?.tag ?? null,
    previous: generations.find((g) => g.snapshot === previous)?.tag ?? null,
    generations: generations.map((g) => ({
      tag: g.tag,
      snapshot: g.snapshot,
      installedAt: new Date(g.installedAt).toISOString(),
      bytes: g.manifest.database.bytes,
      retired: g.retiredAt !== null,
    })),
  });
  emit(io, report);
  return 0;
}

async function install(io: CliIo, run: Run): Promise<number> {
  const config = loadStoryConfig();
  if (!config.explicitDatabase) {
    await assertDistinctStorePaths(config.home, resolveArtworkHomeForGuard());
  }
  const runtime = await startReading(config, {
    background: false,
    // The command exists to install, so the switch does not stop it and it
    // waits out another process's install up to its own budget.
    autoInstall: true,
    lockWaitMs: run.timeoutMs ?? FIRST_INSTALL_TIMEOUT_MS,
    ...run,
  });
  emit(io, {
    state: runtime.state,
    mode: runtime.mode,
    snapshot: runtime.snapshot,
    tag: runtime.tag,
    reason: runtime.reason,
    retry: runtime.retry,
  });
  return runtime.state === "ready" ? 0 : 1;
}

async function upgrade(io: CliIo, run: Run): Promise<number> {
  const config = loadStoryConfig();
  if (config.explicitDatabase) {
    io.stderr("已用 EF_STORY_DB 指定只读数据库，不会安装或替换文本快照。");
    return 1;
  }
  await assertDistinctStorePaths(config.home, resolveArtworkHomeForGuard());
  const runtime = await startReading(config, { background: false, ...run });
  if (runtime.state !== "ready") {
    emit(io, {
      state: runtime.state,
      mode: runtime.mode,
      snapshot: runtime.snapshot,
      tag: runtime.tag,
      reason: runtime.reason,
      retry: runtime.retry,
    });
    if (runtime.reason) io.stderr(runtime.reason);
    return 1;
  }
  const result = await update(runtime.store!, {
    repo: FIRST_RELEASE.repo,
    token: config.githubToken,
    fetcher: run.fetcher,
    pin: config.pin ? parseReadingTag(config.pin) : null,
    signal: AbortSignal.timeout(run.timeoutMs ?? FIRST_INSTALL_TIMEOUT_MS),
  });
  if (result.installed) await pruneAfterInstall(runtime.store!, config.pin);
  emit(io, {
    chosen: result.chosen?.tag ?? null,
    installed: result.installed?.tag ?? null,
    changed: result.changed,
    skipped: result.skipped,
  });
  if (result.changed) io.stderr("新的文本快照代际已设为当前，重启服务后生效。");
  return 0;
}

async function importPackage(io: CliIo, folder: string): Promise<number> {
  const config = loadStoryConfig();
  if (config.explicitDatabase) {
    io.stderr("已用 EF_STORY_DB 指定只读数据库，不会安装或替换文本快照。");
    return 1;
  }
  await assertDistinctStorePaths(config.home, resolveArtworkHomeForGuard());
  const dir = resolve(folder);
  const tag = tagForManifest(await readManifest(dir));
  if (config.pin && tag !== config.pin) {
    throw Error(
      `数据包属于 ${tag}，与 EF_STORY_PIN 锁定的 ${config.pin} 不一致，已拒绝导入`,
    );
  }
  const store = new GenerationStore(config.home);
  const outcome = await store.install(localPackage(dir));
  await pruneAfterInstall(store, config.pin);
  emit(io, {
    snapshot: outcome.info.snapshot,
    tag: outcome.info.tag,
    changed: outcome.changed,
  });
  if (outcome.changed)
    io.stderr("导入的文本快照代际已设为当前，重启服务后生效。");
  return 0;
}

async function verify(io: CliIo): Promise<number> {
  const config = loadStoryConfig();
  if (config.explicitDatabase) {
    const { snapshot, missing } = inspectDatabase(config.explicitDatabase);
    if (missing.length) throw Error(`缺少数据表 ${missing.join("、")}`);
    emit(io, { ok: true, mode: "explicit", snapshot });
    return 0;
  }
  const info = await new GenerationStore(config.home).verify();
  emit(io, { ok: true, mode: "store", snapshot: info.snapshot, tag: info.tag });
  return 0;
}

/** Injection points of the commands; the process environment supplies the rest. */
export interface Run {
  timeoutMs?: number;
  /** Fetch implementation; tests inject a stub so no test reaches the network. */
  fetcher?: typeof fetch;
}

/** Run one `story` command; returns the process exit code. */
export async function runStoryCommand(
  argv: string[],
  io: CliIo = {
    stdout: (text) => void process.stdout.write(text + "\n"),
    stderr: (text) => void process.stderr.write(text + "\n"),
  },
  run: Run = {},
): Promise<number> {
  let options: Options;
  try {
    options = parse(argv);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }
  const [command, argument] = options.positional;
  try {
    if (!command || command === "help") {
      io.stdout(USAGE);
      return command ? 0 : 2;
    }
    if (command === "status") return await status(io);
    if (command === "install")
      return await install(io, {
        ...run,
        timeoutMs: options.timeoutMs ?? run.timeoutMs,
      });
    if (command === "update")
      return await upgrade(io, {
        ...run,
        timeoutMs: options.timeoutMs ?? run.timeoutMs,
      });
    if (command === "verify") return await verify(io);
    if (command === "import" && argument)
      return await importPackage(io, argument);
    io.stderr(
      `未知命令或缺少参数：${options.positional.join(" ") || "(空)"}\n${USAGE}`,
    );
    return 2;
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
