/**
 * Shared tool-handler runtime helpers.
 *
 * Provides two composable wrappers for MCP tool handlers:
 * - `withGracefulError`: catches thrown data/parse errors and returns a
 *   human-readable Chinese text message instead of a raw protocol error.
 * - `withPerfLog`: opt-in (`EF_PERF_LOG=1`) per-call duration, memory
 *   footprint (`rss`/`heapUsed`/`external`/`arrayBuffers` + deltas), and
 *   cache-state summary logged to stderr.
 */

import { enforceMemoryBudget } from "../data/cacheBudget.js";
import { formatCacheSummary, getCacheStats } from "../data/cacheStats.js";
import { createLogger } from "../utils/log.js";

export type ToolResult = { content: Array<{ type: "text"; text: string }> };

const perfLog = createLogger("ef.perf");
const BYTES_PER_MIB = 1024 * 1024;
const REDACTED_TEXT_KEYS = new Set(["pattern", "query"]);

/** Check whether opt-in per-call performance logging is enabled. */
export function isPerfLogEnabled(): boolean {
  const raw = process.env.EF_PERF_LOG?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function toMiB(bytes: number): string {
  return (bytes / BYTES_PER_MIB).toFixed(1);
}

function toSignedMiB(deltaBytes: number): string {
  const val = deltaBytes / BYTES_PER_MIB;
  const sign = val >= 0 ? "+" : "";
  return `${sign}${val.toFixed(1)}`;
}

/**
 * Format a compact, privacy-safe argument summary for perf logs.
 * Free-text search patterns/queries record only their character length.
 */
export function summarizeToolArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    if (REDACTED_TEXT_KEYS.has(key) && typeof value === "string") {
      parts.push(`${key}=len:${value.length}`);
    } else if (typeof value === "string") {
      const compact = value.length > 40 ? `${value.slice(0, 37)}...` : value;
      parts.push(`${key}=${compact}`);
    } else if (typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}=${value}`);
    }
  }
  return parts.length > 0 ? parts.join(" ") : "-";
}

/**
 * Wrap a tool handler with opt-in per-call memory and latency logging.
 *
 * When `EF_PERF_LOG` is unset/false, delegates directly with zero memory
 * sampling overhead. When enabled, logs a single structured line to stderr
 * (never stdout) after the handler completes.
 *
 * Note: `process.memoryUsage()` reports process-wide memory, so under
 * concurrent HTTP requests deltas reflect process-level transitions rather
 * than exclusive per-call attribution.
 */
export function withPerfLog<T extends Record<string, unknown>>(
  toolName: string,
  run: (args: T) => Promise<ToolResult>,
): (args: T) => Promise<ToolResult> {
  return async (args) => {
    if (!isPerfLogEnabled()) {
      return await run(args);
    }
    const before = process.memoryUsage();
    const startMs = performance.now();
    try {
      return await run(args);
    } finally {
      const elapsedMs = (performance.now() - startMs).toFixed(1);
      const after = process.memoryUsage();
      const cacheSummary = formatCacheSummary(getCacheStats());
      perfLog(
        "INFO",
        `tool=${toolName} args=[${summarizeToolArgs(args)}] ms=${elapsedMs} ` +
          `rss=${toMiB(after.rss)}MiB(${toSignedMiB(after.rss - before.rss)}) ` +
          `heap=${toMiB(after.heapUsed)}MiB(${toSignedMiB(after.heapUsed - before.heapUsed)}) ` +
          `ext=${toMiB(after.external)}MiB(${toSignedMiB(after.external - before.external)}) ` +
          `ab=${toMiB(after.arrayBuffers)}MiB(${toSignedMiB(after.arrayBuffers - before.arrayBuffers)}) ` +
          `cache=[${cacheSummary}]`,
      );
    }
  };
}

/**
 * Wrap a tool handler so any thrown error (missing data file, unbound
 * store, parse failure) is caught and returned as a Chinese text message
 * instead of propagating to the MCP framework as a protocol error.
 *
 * Per STYLE.md: "缺失数据 / 网络失败时返回人类可读的中文错误消息作为
 * 工具的 text content，不要抛裸异常给 MCP 框架。"
 *
 * @param domainHint The data-domain name shown in the "not yet synced"
 *                   message (e.g. "GameData", "story bundle").
 */
export function withGracefulError<T extends Record<string, unknown>>(
  domainHint: string,
  run: (args: T) => Promise<ToolResult>,
): (args: T) => Promise<ToolResult> {
  return async (args) => {
    try {
      return await run(args);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const hint = msg.includes("not found") || msg.includes("Dataset file")
        ? `${domainHint}数据缺失——可能尚未同步。请稍候（后台 sync 进行中）或检查网络连接。`
        : `处理请求时出错：${msg}`;
      return { content: [{ type: "text", text: hint }] };
    }
  };
}

/**
 * Compose `withPerfLog` + `withGracefulError` for local-data tool handlers.
 */
export function withTrackedDataTool<T extends Record<string, unknown>>(
  toolName: string,
  domainHint: string,
  run: (args: T) => Promise<ToolResult>,
): (args: T) => Promise<ToolResult> {
  const safeRun = withGracefulError(domainHint, run);
  return withPerfLog(toolName, async (args) => {
    try {
      return await safeRun(args);
    } finally {
      enforceMemoryBudget();
    }
  });
}
