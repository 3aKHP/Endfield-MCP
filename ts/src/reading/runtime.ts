/**
 * Startup of the text snapshot runtime.
 *
 * One process reads exactly one generation, chosen here and kept until the
 * process exits:
 *
 * - `EF_STORY_DB` names a database file. It is opened read-only and never
 *   installed into, updated or replaced.
 * - Otherwise the generation store supplies the current generation. With none
 *   installed, a bounded first install runs unless it is switched off.
 *
 * When a verified generation exists, the periodic background check may
 * install a newer one; that only moves the store's pointers. This process
 * keeps reading its own generation and says on stderr that a restart is
 * needed to use the new one.
 */

import { createLogger } from "../utils/log.js";
import type { StoryConfig } from "../config.js";
import { FIRST_RELEASE } from "./anchor.js";
import type { ReadingManifest } from "./contract.js";
import { parseReadingTag } from "./discovery.js";
import { inspectDatabase } from "./generation.js";
import { GenerationStore } from "./store.js";
import { installFirst, update, type UpdaterOptions } from "./updater.js";

const log = createLogger("ef.reading");

/** Upper bound for the whole first install, download and verification included. */
export const FIRST_INSTALL_TIMEOUT_MS = 15 * 60_000;
/** The first background check runs soon after start, later ones every period. */
const FIRST_CHECK_DELAY_MS = 60_000;
const MIB = 2 ** 20;

export interface ReadingRuntime {
  state: "ready" | "unavailable";
  mode: "explicit" | "store";
  databasePath: string | null;
  snapshot: string | null;
  tag: string | null;
  manifest: ReadingManifest | null;
  /** Why no generation is available, in Chinese. */
  reason: string | null;
  /** The exact command to run to retry, or an explanation when none applies. */
  retry: string | null;
  store: GenerationStore | null;
  update: { enabled: boolean; hours: number } | null;
}

export interface RuntimeOptions {
  /** False for one-shot commands: no background check is scheduled. */
  background?: boolean;
  /** Delay of the first background check; tests shorten it. */
  firstCheckDelayMs?: number;
  /** Overrides the first-install bound. */
  timeoutMs?: number;
  fetcher?: typeof fetch;
  freeBytes?: (path: string) => Promise<number>;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function unavailable(
  mode: ReadingRuntime["mode"],
  reason: string,
  retry: string | null,
  store: GenerationStore | null,
): ReadingRuntime {
  log("ERROR", reason);
  return {
    state: "unavailable",
    mode,
    databasePath: null,
    snapshot: null,
    tag: null,
    manifest: null,
    reason,
    retry,
    store,
    update: null,
  };
}

function fromExplicit(path: string): ReadingRuntime {
  try {
    const { snapshot, missing } = inspectDatabase(path);
    if (missing.length) throw Error(`缺少数据表 ${missing.join("、")}`);
    log(
      "INFO",
      `使用 EF_STORY_DB 指定的只读文本快照（代际 ${snapshot.slice(0, 12)}）`,
    );
    return {
      state: "ready",
      mode: "explicit",
      databasePath: path,
      snapshot,
      tag: null,
      manifest: null,
      reason: null,
      retry: null,
      store: null,
      update: null,
    };
  } catch (err) {
    return unavailable(
      "explicit",
      `EF_STORY_DB 指向的数据库不可用：${describe(err)}。请检查路径和文件，或取消该变量后运行文本快照安装`,
      null,
      null,
    );
  }
}

function updaterOptions(config: StoryConfig): UpdaterOptions {
  return { repo: FIRST_RELEASE.repo, token: config.githubToken };
}

/** Install a first generation under the bounded deadline; throws on failure. */
export async function firstInstall(
  store: GenerationStore,
  config: StoryConfig,
  options: RuntimeOptions,
): Promise<void> {
  await installFirst(store, {
    ...updaterOptions(config),
    anchor: FIRST_RELEASE,
    pin: config.pin ? parseReadingTag(config.pin) : null,
    fetcher: options.fetcher,
    signal: AbortSignal.timeout(options.timeoutMs ?? FIRST_INSTALL_TIMEOUT_MS),
  });
}

/** Look for a newer allowed generation and install it into the store. */
export function backgroundUpdate(
  store: GenerationStore,
  config: StoryConfig,
  options: RuntimeOptions = {},
): Promise<void> {
  const signal = AbortSignal.timeout(FIRST_INSTALL_TIMEOUT_MS);
  return update(store, {
    ...updaterOptions(config),
    pin: config.pin ? parseReadingTag(config.pin) : null,
    fetcher: options.fetcher,
    signal,
  }).then((result) => {
    if (result.installed && result.changed) {
      log(
        "WARN",
        `已安装新的文本快照代际 ${result.installed.tag}，重启服务后生效；本次运行仍读取启动时的代际`,
      );
    } else if (result.installed) {
      log("INFO", `文本快照已是最新可用代际 ${result.installed.tag}`);
    }
  });
}

function schedule(
  store: GenerationStore,
  config: StoryConfig,
  options: RuntimeOptions,
): () => void {
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await backgroundUpdate(store, config, options);
    } catch (err) {
      log("WARN", `检查文本快照更新失败：${describe(err)}`);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(
    () => void run(),
    options.firstCheckDelayMs ?? FIRST_CHECK_DELAY_MS,
  );
  const period = setInterval(
    () => void run(),
    config.updateHours * 60 * 60_000,
  );
  first.unref?.();
  period.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(period);
  };
}

async function fromStore(
  config: StoryConfig,
  options: RuntimeOptions,
): Promise<ReadingRuntime> {
  const store = new GenerationStore(config.home, {
    freeBytes: options.freeBytes,
  });
  await store.open();
  let found = await store.resolve();
  if (!found.info) {
    if (!config.autoInstall) {
      return unavailable(
        "store",
        "尚未安装文本快照，且已用 EF_STORY_AUTO_INSTALL=0 关闭自动安装",
        "endfield-mcp story install",
        store,
      );
    }
    try {
      await firstInstall(store, config, options);
    } catch (err) {
      return unavailable(
        "store",
        `自动安装文本快照失败：${describe(err)}`,
        "endfield-mcp story install",
        store,
      );
    }
    found = await store.resolve();
  }
  const info = found.info;
  if (!info)
    return unavailable(
      "store",
      "没有可用的文本快照代际",
      "endfield-mcp story install",
      store,
    );
  if (found.fellBackFrom) {
    log("WARN", `当前文本快照代际不可用，已改用 ${info.tag}`);
    for (const [snapshot, reason] of Object.entries(found.rejected)) {
      log("WARN", `跳过代际 ${snapshot.slice(0, 12)}：${reason}`);
    }
  }
  // A lease is advisory; a store that cannot record one is still readable.
  await store
    .lease(info)
    .catch((err: unknown) => log("WARN", `无法登记代际占用：${describe(err)}`));
  log(
    "INFO",
    `文本快照就绪：${info.tag}（代际 ${info.snapshot.slice(0, 12)}，${Math.round(info.manifest.database.bytes / MIB)} MiB）`,
  );
  return {
    state: "ready",
    mode: "store",
    databasePath: info.databasePath,
    snapshot: info.snapshot,
    tag: info.tag,
    manifest: info.manifest,
    reason: null,
    retry: null,
    store,
    update: { enabled: config.updateHours > 0, hours: config.updateHours },
  };
}

/**
 * Bind the generation this process will read. Never throws: an unusable
 * setup yields an `unavailable` runtime that carries the reason and the
 * command to retry.
 */
export async function startReading(
  config: StoryConfig,
  options: RuntimeOptions = {},
): Promise<ReadingRuntime> {
  if (config.explicitDatabase) return fromExplicit(config.explicitDatabase);
  const runtime = await fromStore(config, options);
  if (
    runtime.state === "ready" &&
    runtime.update?.enabled &&
    options.background !== false
  ) {
    schedule(runtime.store!, config, options);
  }
  return runtime;
}
