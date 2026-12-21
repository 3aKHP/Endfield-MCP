/**
 * Shared runtime for tool handlers.
 *
 * - `reply` / `replyWith` build a tool result. With `EF_STRUCTURED=1` every
 *   local-data tool also returns the same data as `structuredContent`.
 * - `withTool` wraps a handler with the opt-in performance log
 *   (`EF_PERF_LOG=1`) and turns anything it throws into a Chinese error
 *   result instead of a protocol error, so a caller can read what went wrong
 *   and correct the call.
 */

import { resolveTransport } from "../config.js";
import { createLogger } from "../utils/log.js";
import { UnavailableError } from "../reading/access.js";
import { CursorError } from "../reading/story.js";

export type ToolContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/webp" | "image/png" };

/** What a handler returns. The index signature is the SDK's own result shape. */
export interface ToolResult {
  [key: string]: unknown;
  content: ToolContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export type ToolArgs = Record<string, unknown>;

const perfLog = createLogger("ef.perf");
const toolLog = createLogger("ef.tool");
const MIB = 1024 * 1024;
/** Argument keys whose values are free text and are logged by length only. */
const PRIVATE_KEYS = new Set(["query", "target", "name", "title", "speaker"]);
const FS_ERRNO_RE =
  /^(?:EACCES|EBUSY|EEXIST|EIO|EISDIR|ELOOP|EMFILE|ENAMETOOLONG|ENFILE|ENOENT|ENOSPC|ENOTDIR|ENOTEMPTY|EPERM|EROFS|EXDEV)$/;
const HTTP_URL_RE = /https?:\/\/[^\s'"`<>“”‘’、，。；：！？）》】」』]+/gi;
const HOST_PATH_RES: readonly RegExp[] = [
  /[A-Za-z]:[\\/]/,
  /\\\\[^\s]+/,
  /(?:^|[\s:'"`(=,;!?()[\]{}<>“”‘’、，。；：！？（）【】「」『』《》])\/[^\s'"`<>“”‘’、，。；：！？）」』】》\]]+/,
  /[\u4e00-\u9fff]\/(?:[A-Za-z0-9._-]+|[^\s'"`<>“”‘’、，。；：！？）」』】》\]]+\/[^\s'"`<>“”‘’、，。；：！？）」』】》\]]+)/,
];
const HTTP_SAFE_STORAGE_ERROR =
  "请求处理失败，请检查服务端日志或联系管理员。";
export const HTTP_SAFE_UNAVAILABLE_ERROR =
  "服务当前不可用，请检查服务端日志或联系管理员。";

/** Whether `msg` contains any Unix, Windows, UNC, or file-URI host path token (ignoring http/https URLs). */
export function containsHostPath(msg: string): boolean {
  const withoutUrls = msg.replace(HTTP_URL_RE, " ");
  return HOST_PATH_RES.some((re) => re.test(withoutUrls));
}

/**
 * Redact any message containing raw host filesystem paths before surfacing it
 * over HTTP, returning a fixed safe Chinese message so neither quoted nor
 * unquoted/spaced/non-ASCII path fragments can ever leak.
 */
export function sanitizeHttpErrorMessage(
  msg: string,
  fallback: string = HTTP_SAFE_STORAGE_ERROR,
): string {
  return containsHostPath(msg) ? fallback : msg.trim();
}

function isFsOrErrnoError(err: unknown): err is NodeJS.ErrnoException {
  if (!(err instanceof Error)) return false;
  const e = err as NodeJS.ErrnoException;
  if (typeof e.code === "string" && FS_ERRNO_RE.test(e.code)) return true;
  return typeof e.syscall === "string" || typeof e.path === "string";
}

export function isPerfLogEnabled(): boolean {
  const raw = process.env.EF_PERF_LOG?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function structuredEnabled(): boolean {
  return process.env.EF_STRUCTURED === "1";
}

/** Privacy-safe argument summary: free text is recorded by length only. */
export function summarizeArgs(args: ToolArgs): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    if (typeof value === "string") {
      parts.push(
        PRIVATE_KEYS.has(key)
          ? `${key}=len:${value.length}`
          : `${key}=${value.length > 40 ? `${value.slice(0, 37)}...` : value}`,
      );
    } else if (typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}=${value}`);
    }
  }
  return parts.length ? parts.join(" ") : "-";
}

/** A result whose text is the data as JSON, plus the same data as structured content. */
export function reply(data: object): ToolResult {
  return replyWith(data, JSON.stringify(data));
}

/** A result with a text rendering of `data`, plus the same data as structured content. */
export function replyWith(data: object, text: string): ToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredEnabled()
      ? { structuredContent: data as Record<string, unknown> }
      : {}),
  };
}

/**
 * A plain text result that intentionally bypasses `EF_STRUCTURED=1` so tools
 * such as `ef_artwork` never emit conflicting `structuredContent`.
 */
export function replyTextOnly(text: string, isError = false): ToolResult {
  return isError
    ? { isError: true, content: [{ type: "text", text }] }
    : { content: [{ type: "text", text }] };
}

/**
 * A multimodal `[TextContent, ImageContent]` result that strictly omits
 * `structuredContent` even when `EF_STRUCTURED=1` is enabled (prevents
 * Codex `PreferStructured` from dropping `ImageContent`).
 */
export function replyWithImage(
  text: string,
  image: { data: string; mimeType: "image/webp" | "image/png" },
): ToolResult {
  return {
    content: [
      { type: "text", text },
      { type: "image", data: image.data, mimeType: image.mimeType },
    ],
  };
}

/** An error result: the message is what the caller reads to correct the call. */
export function failure(message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/** Wrap a handler: log its cost when asked, and never let an exception escape. */
export function withTool<T extends ToolArgs>(
  toolName: string,
  run: (args: T) => Promise<ToolResult> | ToolResult,
): (args: T) => Promise<ToolResult> {
  return async (args) => {
    if (!isPerfLogEnabled()) {
      try {
        return await run(args);
      } catch (err) {
        return failure(describe(err, toolName));
      }
    }
    const before = process.memoryUsage();
    const start = performance.now();
    try {
      return await run(args);
    } catch (err) {
      return failure(describe(err, toolName));
    } finally {
      // Process-wide figures: under concurrent requests a delta is not
      // attributable to this call alone.
      const after = process.memoryUsage();
      const miB = (n: number): string => (n / MIB).toFixed(1);
      const delta = (n: number): string => {
        const v = (n / MIB).toFixed(1);
        return `${Number(v) >= 0 ? "+" : ""}${v}`;
      };
      perfLog(
        "INFO",
        `tool=${toolName} args=[${summarizeArgs(args)}] ms=${(performance.now() - start).toFixed(1)} ` +
          `rss=${miB(after.rss)}MiB(${delta(after.rss - before.rss)}) ` +
          `heap=${miB(after.heapUsed)}MiB(${delta(after.heapUsed - before.heapUsed)}) ` +
          `ext=${miB(after.external)}MiB(${delta(after.external - before.external)})`,
      );
    }
  };
}

function describe(err: unknown, toolName: string): string {
  const isHttp = resolveTransport() === "http";
  if (err instanceof UnavailableError) {
    const msg = err.retry ? `${err.message}。请先运行：${err.retry}` : err.message;
    if (isHttp && containsHostPath(msg)) {
      toolLog("WARN", `tool=${toolName} unavailable (path redacted): ${msg}`);
      return HTTP_SAFE_UNAVAILABLE_ERROR;
    }
    return msg;
  }
  if (err instanceof CursorError) {
    const msg = `${err.message}。请从首页重新开始，并把 next 原样作为 cursor 续读。`;
    if (isHttp && containsHostPath(msg)) {
      toolLog("WARN", `tool=${toolName} cursor error (path redacted): ${msg}`);
      return HTTP_SAFE_STORAGE_ERROR;
    }
    return msg;
  }
  if (err instanceof Error) {
    if (err.name === "ZodError") {
      const msg = `参数无效：${err.message}`;
      if (isHttp && containsHostPath(msg)) {
        toolLog("WARN", `tool=${toolName} validation error (path redacted): ${msg}`);
        return HTTP_SAFE_STORAGE_ERROR;
      }
      return msg;
    }
    if (isHttp && (isFsOrErrnoError(err) || containsHostPath(err.message))) {
      toolLog("ERROR", `tool=${toolName} storage error: ${err.message}`);
      return HTTP_SAFE_STORAGE_ERROR;
    }
    return err.message;
  }
  const msg = `处理请求时出错：${String(err)}`;
  if (isHttp && containsHostPath(msg)) {
    toolLog("ERROR", `tool=${toolName} unexpected error: ${msg}`);
    return HTTP_SAFE_STORAGE_ERROR;
  }
  return msg;
}

export { CursorError };
