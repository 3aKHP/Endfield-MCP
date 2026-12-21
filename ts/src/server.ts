#!/usr/bin/env bun
/**
 * Endfield-MCP server entry point.
 *
 * Creates the McpServer instances, binds the wiki client to the loaded
 * config, binds one text snapshot generation for the life of the process,
 * registers the nine tools, then dispatches to the transport selected by
 * EF_TRANSPORT:
 *
 *   stdio (default) — for local Claude Desktop / Claude Code / Chatbox
 *   http            — stateless Streamable HTTP via Bun.serve (remote use)
 *
 * One TS implementation covers both transports. `endfield-mcp story …`
 * manages the text snapshot instead of serving (see `reading/cli.ts`).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import pkg from "../package.json" with { type: "json" };
import { bindWikiConfig } from "./api/endfieldWiki.js";
import { ArtworkAccess } from "./artwork/access.js";
import { runArtworkCommand } from "./artwork/cli.js";
import { loadConfig, retiredSettingsInUse } from "./config.js";
import { bindCharacterStore } from "./data/characters.js";
import { SnapshotStore } from "./data/snapshotStore.js";
import { bindTextStore } from "./data/texts.js";
import { bindWorldviewStore } from "./data/worldview.js";
import { ReadingAccess } from "./reading/access.js";
import { runStoryCommand } from "./reading/cli.js";
import { SnapshotReader } from "./reading/reader.js";
import {
  FIRST_INSTALL_WAIT_MS,
  startReading,
  type ReadingRuntime,
} from "./reading/runtime.js";
import { assertDistinctStorePaths } from "./store/storeKind.js";
import { TOOL_NAMES, registerTools } from "./tools/index.js";
import {
  HTTP_SAFE_UNAVAILABLE_ERROR,
  containsHostPath,
  sanitizeHttpErrorMessage,
} from "./tools/toolRuntime.js";
import type { HealthReport } from "./transports/http.js";
import { runHttp } from "./transports/http.js";
import { runStdio } from "./transports/stdio.js";
import { createLogger } from "./utils/log.js";

// ---------------------------------------------------------------------------
// Identity + logging
// ---------------------------------------------------------------------------

const SERVER_NAME = "Endfield_Wiki_Assistant";
// Single source of truth: read version from package.json rather than a
// hand-maintained string literal (v0.3.2 shipped reporting "0.3.1").
const SERVER_VERSION = pkg.version;

const log = createLogger("ef.server");

// ---------------------------------------------------------------------------
// Snapshot binding
// ---------------------------------------------------------------------------

/** Give the character and worldview projections the snapshot as their store. */
function bindProjections(reader: SnapshotReader): void {
  const store = new SnapshotStore(reader.db, reader.snapshot);
  // Text lookup must bind first: the other projections resolve names through it.
  bindTextStore(store);
  bindCharacterStore(store);
  bindWorldviewStore(store);
}

/** One access object for the whole process: either a bound reader or the reason. */
function openAccess(runtime: ReadingRuntime): ReadingAccess {
  if (runtime.state !== "ready" || !runtime.databasePath) {
    return ReadingAccess.unavailable(
      runtime.reason ?? "没有可用的文本快照",
      runtime.retry,
    );
  }
  const reader = SnapshotReader.open(runtime.databasePath);
  bindProjections(reader);
  return ReadingAccess.ready(
    reader,
    runtime.tag,
    runtime.manifest?.database.bytes ?? 0,
  );
}

export const healthOf = (access: ReadingAccess): HealthReport => {
  const { status } = access;
  if (status.state === "ready") {
    return {
      status: 200,
      body: {
        status: "ok",
        snapshot: status.snapshot.slice(0, 12),
        tag: status.tag,
      },
    };
  }
  let reason = status.reason;
  if (containsHostPath(reason)) {
    log("WARN", `health unavailable (path redacted): ${reason}`);
    reason = sanitizeHttpErrorMessage(reason, HTTP_SAFE_UNAVAILABLE_ERROR);
  }
  let retry = status.retry;
  if (retry && containsHostPath(retry)) {
    log("WARN", `health retry hint (path redacted): ${retry}`);
    retry = null;
  }
  return {
    status: 503,
    body: { status: "unavailable", reason, retry },
  };
};

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // `endfield-mcp story …` and `endfield-mcp artwork …` manage local stores; they never serve.
  if (process.argv[2] === "story") {
    process.exitCode = await runStoryCommand(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === "artwork") {
    process.exitCode = await runArtworkCommand(process.argv.slice(3));
    return;
  }
  const cfg = loadConfig();
  bindWikiConfig(cfg);
  const retired = retiredSettingsInUse();
  if (retired.length) {
    log(
      "WARN",
      `${retired.join("、")} 已不再使用：游戏资料现在来自文本快照，相关设置以 EF_STORY_ 开头。`,
    );
  }

  // Fail fast if story and artwork stores overlap or nest before either runtime
  // can stage, auto-install, or write `.store-kind` into either directory —
  // even when EF_ARTWORK_MODE=off or artwork config is invalid, so story
  // startup/staging can never clobber a nested artwork store.
  if (!cfg.story.explicitDatabase) {
    await assertDistinctStorePaths(cfg.story.home, cfg.artwork.home);
  }

  // One process reads one generation, chosen here and kept until it exits.
  // A first install that has not finished within the budget goes on in the
  // background: clients must never see a blocked initialization.
  const runtime = await startReading(cfg.story, {
    firstInstallWaitMs: FIRST_INSTALL_WAIT_MS,
  });
  const access = openAccess(runtime);
  const artwork = await ArtworkAccess.open({
    config: cfg.artwork,
    storyHome: cfg.story.explicitDatabase ? undefined : cfg.story.home,
    reading: access,
    transport: cfg.transport,
  });
  if (access.status.state === "ready") {
    const status = access.status;
    log(
      "INFO",
      `已绑定文本快照 ${status.tag ?? "未命名代际"}（代际 ${status.snapshot.slice(0, 12)}）；工具：${TOOL_NAMES.join("、")}`,
    );
  }
  log(
    "INFO",
    `Endfield-MCP ${SERVER_VERSION} starting (transport=${cfg.transport}, wiki=${cfg.wikiEndpoint}, local data=${access.available ? "ready" : "unavailable"}, artwork=${artwork.status.state})`,
  );

  const factory = () => {
    const server = new McpServer({
      name: SERVER_NAME,
      version: SERVER_VERSION,
    });
    registerTools(server, access, artwork);
    return server;
  };

  let stopTransport: (() => Promise<void>) | null = null;
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      try {
        await stopTransport?.();
      } catch {
        // best effort on signal
      }
      access.close();
      await artwork.close().catch(() => undefined);
      await runtime.release?.().catch(() => undefined);
      log("INFO", `收到 ${signal}，已释放文本快照租约并退出`);
      process.exit(0);
    })();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  if (cfg.transport === "http") {
    // Nothing listens before the snapshot is bound (or its absence is known).
    stopTransport = await runHttp(factory, {
      port: cfg.httpPort,
      host: cfg.httpHost,
      health: () => healthOf(access),
    });
  } else {
    const stdioServer = factory();
    stopTransport = async () => {
      await stdioServer.close();
    };
    await runStdio(stdioServer);
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    log("ERROR", `Fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
