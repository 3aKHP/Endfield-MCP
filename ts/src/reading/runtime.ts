/**
 * Startup of the text snapshot runtime.
 *
 * One process reads exactly one generation, chosen here and kept until the
 * process exits:
 *
 * - `EF_STORY_DB` names a database file. It is opened read-only and never
 *   installed into, updated or replaced.
 * - Otherwise the generation store supplies the current generation. With none
 *   installed, a bounded first install runs unless it is switched off;
 *   startup waits for it only briefly, and an unfinished install goes on in
 *   the background to be bound at the next start.
 *
 * When a verified generation exists, the periodic background check may
 * install a newer one; that only moves the store's pointers. This process
 * keeps reading its own generation and says on stderr that a restart is
 * needed to use the new one.
 */

import { access } from "node:fs/promises";
import { createLogger } from "../utils/log.js";
import type { StoryConfig } from "../config.js";
import { FIRST_RELEASE, anchorReady } from "./anchor.js";
import type { ReadingManifest } from "./contract.js";
import { parseReadingTag } from "./discovery.js";
import { inspectDatabase, type GenerationInfo } from "./generation.js";
import { GenerationStore, type Resolution } from "./store.js";
import { installFirst, update, type UpdaterOptions } from "./updater.js";

const log = createLogger("ef.reading");

/** Upper bound for the whole first install, download and verification included. */
export const FIRST_INSTALL_TIMEOUT_MS = 15 * 60_000;
/**
 * How long startup waits for the first install before going on without a
 * snapshot. A few seconds, well inside MCP clients' initialization timeout;
 * the install itself keeps running in the background and the next start
 * binds what it produced.
 */
export const FIRST_INSTALL_WAIT_MS = 8_000;
/** The first background check runs soon after start, later ones every period. */
const FIRST_CHECK_DELAY_MS = 60_000;
const MIB = 2 ** 20;

/** Told while the first install still runs in the background. */
const FIRST_INSTALL_BACKGROUND_REASON =
  "首次安装正在后台进行：需下载数据包（百 MB 量级，视网络状况需数分钟）并完成校验，" +
  "本次启动暂不提供文本快照；安装完成后下次启动自动生效。" +
  "可运行 endfield-mcp story install 等待安装完成。";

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
  /** Release the advisory lease held on the bound generation, if any. */
  release?: () => Promise<void>;
}

export interface RuntimeOptions {
  /** False for one-shot commands: no background check is scheduled. */
  background?: boolean;
  /** Delay of the first background check; tests shorten it. */
  firstCheckDelayMs?: number;
  /** Overrides the first-install bound. */
  timeoutMs?: number;
  /**
   * How long to wait for the first install before going on without it.
   * Unset, the caller waits for the install — `story install` exists to
   * wait; the server passes {@link FIRST_INSTALL_WAIT_MS} so that clients
   * never see a blocked initialization.
   */
  firstInstallWaitMs?: number;
  /**
   * Overrides `EF_STORY_AUTO_INSTALL`, so that `story install` installs
   * whatever the switch says: it is a person asking, not a startup.
   */
  autoInstall?: boolean;
  /** How long to wait for another writer's install before giving up. */
  lockWaitMs?: number;
  fetcher?: typeof fetch;
  freeBytes?: (path: string) => Promise<number>;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The command that improves the reported state. While the first-release
 * anchor is unfilled, `story install` has nothing to download and can only
 * repeat the failure, so the hint names the import form instead.
 */
function retryHint(): string {
  return anchorReady(FIRST_RELEASE)
    ? "endfield-mcp story install"
    : "endfield-mcp story import <数据包目录>";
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
): Promise<GenerationInfo> {
  return installFirst(store, {
    ...updaterOptions(config),
    anchor: FIRST_RELEASE,
    pin: config.pin ? parseReadingTag(config.pin) : null,
    fetcher: options.fetcher,
    signal: AbortSignal.timeout(options.timeoutMs ?? FIRST_INSTALL_TIMEOUT_MS),
  });
}

/**
 * Look for a newer allowed generation and install it into the store.
 *
 * The scheduler's decision (contract §7.6: 自动更新只向前；显式锁定代际时不自动更新):
 * without a pin, `update` compares against the current generation and only
 * moves the pointers forward in the tag ranking. With `EF_STORY_PIN` the
 * background check does nothing at all — the pin branch of the selection
 * rules picks the pinned release whenever it differs from `current`,
 * regardless of rank, so a scheduled run could move `current` backwards and
 * change what the next start binds. The pin stays enforced through
 * `story install` and `story update`, which run because a person asked.
 */
export function backgroundUpdate(
  store: GenerationStore,
  config: StoryConfig,
  options: RuntimeOptions = {},
): Promise<void> {
  if (config.pin) return Promise.resolve();
  const signal = AbortSignal.timeout(FIRST_INSTALL_TIMEOUT_MS);
  return update(store, {
    ...updaterOptions(config),
    pin: config.pin ? parseReadingTag(config.pin) : null,
    fetcher: options.fetcher,
    signal,
  }).then(async (result) => {
    if (result.installed) await pruneAfterInstall(store, config.pin);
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

type FirstInstallResult =
  | { outcome: "installed"; snapshot: string }
  | { outcome: "background" }
  | { outcome: "failed"; reason: string };

/**
 * Run the first install, waiting at most `firstInstallWaitMs` for it. Past
 * the budget the install keeps running in the background and `"background"`
 * is returned: startup goes on without a snapshot, and the next start binds
 * what the install produced. A failure that lands inside the budget is
 * reported as `"failed"` instead — nothing is running, so the reason and the
 * retry command must say so.
 */
async function waitFirstInstall(
  store: GenerationStore,
  config: StoryConfig,
  options: RuntimeOptions,
): Promise<FirstInstallResult> {
  const install = firstInstall(store, config, options);
  const budget = options.firstInstallWaitMs;
  if (budget === undefined) {
    // One-shot commands exist to wait, so they keep waiting for the install.
    try {
      return { outcome: "installed", snapshot: (await install).snapshot };
    } catch (err) {
      return { outcome: "failed", reason: describe(err) };
    }
  }
  let failure: string | null = null;
  const settled = await Promise.race([
    install.then(
      () => true,
      (err: unknown) => {
        failure = describe(err);
        log("ERROR", `自动安装文本快照失败：${failure}`);
        return false;
      },
    ),
    Bun.sleep(budget).then(() => false),
  ]);
  // Settled resolved: the install is done and its generation was fully
  // verified by this process, so the bind below can trust it.
  if (settled)
    return { outcome: "installed", snapshot: (await install).snapshot };
  if (failure !== null) return { outcome: "failed", reason: failure };
  // Whatever the background run ends up doing must stay logged — and its
  // rejection must stay handled — after this function has returned.
  void install.then(
    () => log("INFO", "后台安装文本快照完成，重启服务后生效"),
    () => undefined,
  );
  return { outcome: "background" };
}

const accessible = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * Resolve the generation this process reads and hold a lease on it.
 *
 * The lease is written before the last check that the directory is still
 * complete: a prune that scanned between the resolve and the lease may have
 * removed the generation, and the bind then resolves again instead of
 * failing when the reader opens the database. Once the lease exists, later
 * prunes leave the generation alone.
 */
async function bindGeneration(
  store: GenerationStore,
  verifiedSnapshot?: string,
): Promise<{ resolution: Resolution; release: (() => Promise<void>) | null } | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await store.resolve({ verifiedSnapshot });
    if (!found.info) return { resolution: found, release: null };
    const release = await store.lease(found.info).catch((err: unknown) => {
      // A lease is advisory; a store that cannot record one is still readable.
      log("WARN", `无法登记代际占用：${describe(err)}`);
      return null;
    });
    if (await accessible(found.info.databasePath)) {
      return { resolution: found, release };
    }
    await release?.().catch(() => undefined);
  }
  return null;
}

/**
 * Upkeep after a successful install: drop generations nothing uses any
 * more, keeping the pinned one, the pointers and everything leased. A prune
 * that cannot run (a concurrent writer holds the store) is left to the next
 * install.
 */
export async function pruneAfterInstall(
  store: GenerationStore,
  pin: string | null,
): Promise<void> {
  try {
    const removed = await store.pruneForPin(pin);
    if (removed.length)
      log("INFO", `已清理不再使用的文本快照代际 ${removed.length} 个`);
  } catch (err) {
    log("WARN", `清理退役的文本快照代际失败：${describe(err)}`);
  }
}

async function fromStore(
  config: StoryConfig,
  options: RuntimeOptions,
): Promise<ReadingRuntime> {
  const store = new GenerationStore(config.home, {
    freeBytes: options.freeBytes,
    lockWaitMs: options.lockWaitMs,
  });
  await store.open();
  let bound = await bindGeneration(store);
  let found = bound?.resolution ?? null;
  let release = bound?.release ?? null;
  if (
    found &&
    !found.info &&
    Object.keys(found.rejected).length > 0 &&
    (await store.list()).length > 0 &&
    // An explicit `story install` is a person asking for exactly the repair
    // this state needs, so it goes on to the anchored first install below.
    // Startup keeps reporting instead of re-downloading on its own.
    !options.autoInstall
  ) {
    // Generations are installed but none of them is usable (damaged past
    // its identity, say). Installing cannot fix that silently; report what
    // was rejected so the operator can verify or reinstall.
    for (const [snapshot, reason] of Object.entries(found.rejected)) {
      log("WARN", `跳过代际 ${snapshot.slice(0, 12)}：${reason}`);
    }
    return unavailable(
      "store",
      `没有可用的文本快照代际（${Object.values(found.rejected).join("；")}）`,
      `先运行 endfield-mcp story verify 查看详情，再用 ${retryHint()} 重新安装`,
      store,
    );
  }
  if (!found || !found.info) {
    const autoInstall = options.autoInstall ?? config.autoInstall;
    if (!autoInstall) {
      return unavailable(
        "store",
        "尚未安装文本快照，且已用 EF_STORY_AUTO_INSTALL=0 关闭自动安装",
        retryHint(),
        store,
      );
    }
    const result = await waitFirstInstall(store, config, options);
    if (result.outcome === "failed") {
      return unavailable(
        "store",
        `自动安装文本快照失败：${result.reason}`,
        retryHint(),
        store,
      );
    }
    if (result.outcome === "background") {
      return unavailable(
        "store",
        FIRST_INSTALL_BACKGROUND_REASON,
        retryHint(),
        store,
      );
    }
    await pruneAfterInstall(store, config.pin);
    bound = await bindGeneration(store, result.snapshot);
    found = bound?.resolution ?? null;
    release = bound?.release ?? null;
  }
  const info = found?.info;
  if (!found || !info)
    return unavailable("store", "没有可用的文本快照代际", retryHint(), store);
  if (found.fellBackFrom) {
    log("WARN", `当前文本快照代际不可用，已改用 ${info.tag}`);
    for (const [snapshot, reason] of Object.entries(found.rejected)) {
      log("WARN", `跳过代际 ${snapshot.slice(0, 12)}：${reason}`);
    }
  }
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
    release: release ?? undefined,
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
