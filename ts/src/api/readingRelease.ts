/**
 * GitHub Release client: lists the releases of a repository page by page and
 * downloads release assets. This is the only module that issues HTTP for
 * text snapshots and artwork release discovery/assets.
 *
 * Trust rules it implements:
 * - Metadata comes from the release repository's API. An optional token is
 *   attached to those API requests only; a redirected API call is an error.
 * - Assets are fetched from their public download URLs with no credentials.
 *   At most three redirects are followed and every hop must be HTTPS.
 * - Asset bytes are never trusted here: each download is bounded by a size
 *   cap and the caller verifies digests from the metadata it trusted.
 * - Transient HTTP 429 / retryable 403 rate-limit / 5xx / transient network
 *   errors are retried with bounded exponential or capped `Retry-After`
 *   backoff while honoring caller `AbortSignal` deadlines.
 */

import { open, rm } from "node:fs/promises";
import { withFsRetry } from "../store/fsRetry.js";

export interface ReleaseAsset {
  name: string;
  size: number;
  url: string;
}

export interface Release {
  tag: string;
  draft: boolean;
  prerelease: boolean;
  assets: ReleaseAsset[];
}

export interface RetryOptions {
  /** Maximum transient retries per HTTP request (default 2; 0 disables retries). */
  maxRetries?: number;
  /** Base backoff delay in ms when `Retry-After` is absent (default 200). */
  retryBaseDelayMs?: number;
  /** Upper bound in ms for any single retry sleep including `Retry-After` (default 5000). */
  maxRetryDelayMs?: number;
}

export interface ReleaseClientOptions extends RetryOptions {
  /** GitHub token for the API only; never sent to asset hosts. */
  token?: string | null;
  /** Fetch implementation; tests inject a stub so no test touches the network. */
  fetcher?: typeof fetch;
  /** API origin; tests point it at an inert URL. */
  apiBase?: string;
  /** Most pages to read before giving up (100 releases per page). */
  maxPages?: number;
  /** Per-request timeout for metadata requests. */
  timeoutMs?: number;
  /** Caller-supplied abort signal, combined with the per-page timeout. */
  signal?: AbortSignal;
}

export interface DownloadOptions extends RetryOptions {
  fetcher?: typeof fetch;
  /** Hard cap on accepted bytes. */
  maxBytes: number;
  /** Aborts the transfer; the caller bounds the whole operation with it. */
  signal?: AbortSignal;
}

const API_ORIGIN = "https://api.github.com";
const API_VERSION = "2022-11-28";
const PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 20;
const METADATA_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_MS = 200;
export const DEFAULT_MAX_RETRY_DELAY_MS = 5_000;
/**
 * Hard cap for one metadata response body. A real page of 100 releases sits
 * far below it; anything bigger is a hostile or broken answer and is cut
 * unread instead of buffered.
 */
const LISTING_MAX_BYTES = 16 * 2 ** 20;
const MAX_REDIRECTS = 3;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "endfield-mcp";
const REPO_ID = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

interface RawRelease {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

function failure(status: number, response: Response): Error {
  if (
    (status === 403 || status === 429) &&
    response.headers.get("x-ratelimit-remaining") === "0"
  ) {
    return Error(
      "GitHub 接口请求次数已达上限，请稍后重试，或配置 GITHUB_TOKEN",
    );
  }
  return Error(`GitHub 接口返回 HTTP ${status}`);
}

function isRetryableStatus(status: number, response: Response): boolean {
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  if (status === 403) {
    return (
      response.headers.get("retry-after") !== null ||
      response.headers.get("x-ratelimit-remaining") === "0"
    );
  }
  return false;
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

function computeRetryDelayMs(
  attempt: number,
  response: Response | null,
  options: RetryOptions,
): number {
  const base = Math.max(0, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS);
  const cap = Math.max(0, options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS);
  const retryAfter = response ? parseRetryAfterMs(response.headers.get("retry-after")) : null;
  const rawDelay = retryAfter !== null ? retryAfter : base * 2 ** attempt;
  return Math.min(Math.max(0, rawDelay), cap);
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortReason(signal);
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithRetry(
  fetcher: typeof fetch,
  url: string,
  initFactory: () => RequestInit,
  options: RetryOptions & { signal?: AbortSignal },
): Promise<Response> {
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    let response: Response;
    try {
      response = await fetcher(url, initFactory());
    } catch (err) {
      if (options.signal?.aborted || attempt >= maxRetries) throw err;
      const delay = computeRetryDelayMs(attempt, null, options);
      await sleepWithSignal(delay, options.signal);
      continue;
    }
    if (isRetryableStatus(response.status, response) && attempt < maxRetries) {
      const delay = computeRetryDelayMs(attempt, response, options);
      await response.body?.cancel().catch(() => undefined);
      await sleepWithSignal(delay, options.signal);
      continue;
    }
    return response;
  }
}

function normalize(item: RawRelease): Release {
  const assets = Array.isArray(item.assets) ? item.assets : [];
  return {
    tag: typeof item.tag_name === "string" ? item.tag_name : "",
    draft: item.draft === true,
    prerelease: item.prerelease === true,
    assets: assets.flatMap((a) => {
      const raw = a as {
        name?: unknown;
        size?: unknown;
        browser_download_url?: unknown;
      };
      return typeof raw.name === "string" &&
        typeof raw.size === "number" &&
        typeof raw.browser_download_url === "string"
        ? [{ name: raw.name, size: raw.size, url: raw.browser_download_url }]
        : [];
    }),
  };
}

/** Every release of the repository, across all pages, in the API's own order. */
export async function listReleases(
  repo: string,
  options: ReleaseClientOptions = {},
): Promise<Release[]> {
  if (!REPO_ID.test(repo)) throw Error("发布仓标识无效");
  const fetcher = options.fetcher ?? fetch;
  const origin = (options.apiBase ?? API_ORIGIN).replace(/\/+$/, "");
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": USER_AGENT,
    "x-github-api-version": API_VERSION,
  };
  if (options.token) headers.authorization = `Bearer ${options.token}`;

  const releases: Release[] = [];
  for (let page = 1; ; page++) {
    const url = `${origin}/repos/${repo}/releases?per_page=${PAGE_SIZE}&page=${page}`;
    const response = await fetchWithRetry(
      fetcher,
      url,
      () => {
        const pageTimeout = AbortSignal.timeout(
          options.timeoutMs ?? METADATA_TIMEOUT_MS,
        );
        const signal = options.signal
          ? AbortSignal.any([pageTimeout, options.signal])
          : pageTimeout;
        return {
          headers,
          redirect: "manual",
          signal,
        };
      },
      options,
    );
    if (REDIRECTS.has(response.status)) {
      await response.body?.cancel();
      throw Error("GitHub 接口出现意外重定向，已拒绝跟随");
    }
    if (response.status !== 200) {
      const message = failure(response.status, response);
      await response.body?.cancel();
      throw message;
    }
    const items: unknown = await readJsonResponse(response, LISTING_MAX_BYTES);
    if (!Array.isArray(items)) throw Error("GitHub 接口返回了无法识别的内容");
    releases.push(...items.map(normalize));
    if (items.length < PAGE_SIZE) return releases;
    if (page >= maxPages)
      throw Error("Release 数量超过分页上限，无法确认已列出全部");
  }
}

/**
 * Open an asset URL for reading. Follows at most `MAX_REDIRECTS` redirects,
 * each of which must be an HTTPS URL, and sends no credential of any kind.
 */
export async function openAsset(
  url: string,
  options: DownloadOptions,
): Promise<Response> {
  const fetcher = options.fetcher ?? fetch;
  let current = url;
  for (let hop = 0; ; hop++) {
    if (new URL(current).protocol !== "https:")
      throw Error("只接受 HTTPS 下载地址");
    const response = await fetchWithRetry(
      fetcher,
      current,
      () => ({
        headers: { "user-agent": USER_AGENT, "accept-encoding": "identity" },
        redirect: "manual",
        signal: options.signal,
      }),
      options,
    );
    if (REDIRECTS.has(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw Error("下载重定向缺少目标地址");
      if (hop >= MAX_REDIRECTS) throw Error("下载重定向次数超过上限");
      current = new URL(location, current).toString();
      continue;
    }
    if (response.status !== 200) {
      const message = failure(response.status, response);
      await response.body?.cancel();
      throw message;
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      await response.body?.cancel();
      throw Error("下载内容超过大小上限");
    }
    return response;
  }
}

async function readBounded(
  response: Response,
  maxBytes: number,
  sink: (chunk: Uint8Array) => void | Promise<void>,
  onSizeCap?: () => void,
): Promise<number> {
  if (!response.body) throw Error("下载响应没有内容");
  const reader = response.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        onSizeCap?.();
        throw Error("下载内容超过大小上限");
      }
      await sink(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  }
  return size;
}

/** Read a JSON metadata body within a hard cap; parse trouble stays readable. */
async function readJsonResponse(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const parts: Uint8Array[] = [];
  await readBounded(response, maxBytes, (chunk) => void parts.push(chunk));
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw Error(
      "GitHub 接口返回的内容不是合法的 JSON（可能来自代理或网络门户）",
    );
  }
}

/** Read a small asset (a manifest or statistics file) fully into memory with bounded stream retries. */
export async function readAsset(
  asset: ReleaseAsset,
  options: DownloadOptions,
): Promise<Buffer> {
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    const response = await openAsset(asset.url, {
      ...options,
      maxRetries: Math.max(0, maxRetries - attempt),
    });
    const parts: Uint8Array[] = [];
    let sizeCapHit = false;
    try {
      await readBounded(
        response,
        options.maxBytes,
        (chunk) => void parts.push(chunk),
        () => {
          sizeCapHit = true;
        },
      );
      return Buffer.concat(parts);
    } catch (err) {
      await response.body?.cancel().catch(() => undefined);
      const isFatal =
        sizeCapHit || !response.body || options.signal?.aborted === true;
      if (isFatal || attempt >= maxRetries) throw err;
      const delay = computeRetryDelayMs(attempt, null, options);
      await sleepWithSignal(delay, options.signal);
    }
  }
}

/**
 * Stream an asset to a new file under the size cap with bounded retries on
 * transient body-stream read errors. Cleans up any partial file between
 * attempts, honors caller `AbortSignal`, and never retries fatal errors
 * (size-cap overflow, HTTP 404/401, or local filesystem errors).
 */
export async function downloadAsset(
  asset: ReleaseAsset,
  destination: string,
  options: DownloadOptions,
): Promise<number> {
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    const response = await openAsset(asset.url, {
      ...options,
      maxRetries: Math.max(0, maxRetries - attempt),
    });
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    let sinkError: unknown = null;
    let sizeCapHit = false;
    try {
      handle = await open(destination, "wx");
      const size = await readBounded(
        response,
        options.maxBytes,
        async (chunk) => {
          try {
            await handle!.write(chunk);
          } catch (err) {
            sinkError = err;
            throw err;
          }
        },
        () => {
          sizeCapHit = true;
        },
      );
      await handle.close();
      handle = null;
      return size;
    } catch (err) {
      const hadHandle = handle !== null;
      if (handle) {
        await handle.close().catch(() => undefined);
        handle = null;
      }
      if (hadHandle) {
        await withFsRetry(() => rm(destination, { force: true })).catch(() => undefined);
      }
      await response.body?.cancel().catch(() => undefined);
      const isLocalOrFatal =
        !hadHandle ||
        sinkError !== null ||
        sizeCapHit ||
        !response.body ||
        options.signal?.aborted === true;
      if (isLocalOrFatal || attempt >= maxRetries) {
        throw err;
      }
      const delay = computeRetryDelayMs(attempt, null, options);
      await sleepWithSignal(delay, options.signal);
    }
  }
}
