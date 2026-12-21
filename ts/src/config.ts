/**
 * Runtime configuration for Endfield-MCP.
 *
 * Three independent settings groups live here:
 *
 *   - The Wiki client. endfield.wiki.gg sits behind a WAF whose rules have
 *     shifted over time, so USER_AGENT / WIKI_REFERER / WIKI_ACCEPT are
 *     first-class. As of 2026-12 a descriptive bot User-Agent passes while
 *     a browser-like one is served a JavaScript challenge (HTTP 403).
 *   - The transport: stdio by default, stateless Streamable HTTP otherwise.
 *   - The text snapshot store (see `StoryConfig`). Game text arrives as
 *     verified snapshots published by the data pipeline; nothing is read
 *     from a game installation or a mirrored bundle.
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";

import pkg from "../package.json" with { type: "json" };

// ---------------------------------------------------------------------------
// Wiki endpoint constants
// ---------------------------------------------------------------------------

/**
 * Default MediaWiki API endpoint for the Endfield Talos Wiki.
 * endfield.wiki.gg runs MediaWiki 1.43.6 behind a WAF; header requirements
 * are set by that WAF and have changed over time (see DEFAULT_WIKI_UA and
 * endfieldWiki.ts).
 */
export const DEFAULT_WIKI_ENDPOINT = "https://endfield.wiki.gg/api.php";

/**
 * Referer sent with every wiki request. Earlier probing suggested the WAF
 * keyed on it; as of 2026-12 it makes no measurable difference either way.
 * Kept configurable and on by default because it is harmless and deployers
 * may still need it (EF_WIKI_REFERER).
 */
export const DEFAULT_WIKI_REFERER = "https://endfield.wiki.gg/";

/**
 * Descriptive bot User-Agent: `<product>/<version> (+<project URL>)`, with
 * the version coming from package.json — the same single source of version
 * the server identity uses. The wiki WAF's rules have changed over time;
 * as of 2026-12 a browser-like User-Agent (the old default here) is answered
 * with an HTTP 403 JavaScript challenge on every api.php action, while a
 * descriptive bot UA passes. Override per deployment via EF_WIKI_UA.
 */
export const DEFAULT_WIKI_UA = `endfield-mcp/${pkg.version} (+https://github.com/3aKHP/EndField-MCP)`;

/** Minimum seconds between wiki API requests (politeness, not WAF-driven). */
export const RATE_LIMIT_INTERVAL = 1.5;

// ---------------------------------------------------------------------------
// Default directories
// ---------------------------------------------------------------------------

/** Fixed volume mount-point inside the Docker image. */
const DOCKER_VOLUME_PATH = "/data/endfield";

function resolveDefaultBasePath(
  env: Record<string, string | undefined>,
): string {
  if (env["EF_MCP_ROOT"] === "/app") return DOCKER_VOLUME_PATH;
  if (process.platform === "win32") {
    return env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local");
  }
  return env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share");
}

const APP_DIR = join(resolveDefaultBasePath(process.env), "endfield-mcp");

/** Directory the previous data system used. Nothing reads it any more. */
export const LEGACY_DATA_PATH = join(APP_DIR, "data");

/**
 * Directory of the text snapshot store when `EF_STORY_HOME` is not set. It
 * sits beside the previous data directory (inside the mounted volume on
 * Docker), so nothing written there can be mistaken for a snapshot.
 */
export function defaultStoryHome(
  env: Record<string, string | undefined> = process.env,
): string {
  if (env["EF_MCP_ROOT"] === "/app")
    return join(resolveDefaultBasePath(env), "reading");
  return join(resolveDefaultBasePath(env), "endfield-mcp", "reading");
}

export const DEFAULT_STORY_HOME = defaultStoryHome();

/** Default directory of the optional artwork store, sitting beside `reading/`. */
export function defaultArtworkHome(
  env: Record<string, string | undefined> = process.env,
): string {
  if (env["EF_MCP_ROOT"] === "/app")
    return join(resolveDefaultBasePath(env), "artwork");
  return join(resolveDefaultBasePath(env), "endfield-mcp", "artwork");
}

export const DEFAULT_ARTWORK_HOME = defaultArtworkHome();

// ---------------------------------------------------------------------------
// Transport selection
// ---------------------------------------------------------------------------

export type Transport = "stdio" | "http";

export function resolveTransport(): Transport {
  const raw = (process.env["EF_TRANSPORT"] ?? "stdio").toLowerCase();
  if (raw === "http" || raw === "streamable-http") return "http";
  return "stdio";
}

// ---------------------------------------------------------------------------
// Text snapshot store configuration
// ---------------------------------------------------------------------------

/** Interval between background checks for a newer text snapshot, in hours. */
export const DEFAULT_STORY_UPDATE_HOURS = 24;

/**
 * Upper bound for `EF_STORY_UPDATE_HOURS`. A timer cannot be scheduled past
 * 2^31 - 1 ms (about 596.5 h): past that, `setInterval` overflows and its
 * callback fires immediately, turning the guarded check into a continuous
 * release-listing poll. Larger values are clamped, `0` still means off.
 */
export const MAX_STORY_UPDATE_HOURS = 596;

export interface StoryConfig {
  /** `EF_STORY_DB`: a database to read as-is. Never installed into or replaced. */
  explicitDatabase: string | null;
  /** `EF_STORY_HOME`: directory of the generation store. */
  home: string;
  /** False when `EF_STORY_AUTO_INSTALL=0` disables the bounded first install. */
  autoInstall: boolean;
  /** Hours between background checks; 0 switches them off. */
  updateHours: number;
  /** `EF_STORY_PIN`: release tag of the generation to stay on. */
  pin: string | null;
  /** `GITHUB_TOKEN`: raises the API rate limit of release discovery. */
  githubToken: string | null;
}

function nonNegativeNumber(raw: string, label: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw Error(`${label} 必须是不小于 0 的数字`);
  }
  return value;
}

const CANONICAL_PIN_RE = /^reading-([A-Za-z0-9._-]+)-r([1-9]\d*)$/;

function validStoryPin(pin: string): boolean {
  const m = CANONICAL_PIN_RE.exec(pin);
  if (!m?.[1] || !m[2]) return false;
  const revision = Number(m[2]);
  if (!Number.isSafeInteger(revision) || revision < 1) return false;
  const ranks = m[1].match(/\d+/g);
  return Boolean(ranks && ranks.every((d) => Number.isSafeInteger(Number(d))));
}

function parseHttpPort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 3000;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw Error(`PORT 必须是 0–65535 的整数，收到：${raw}`);
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw Error(`PORT 必须是 0–65535 的整数，收到：${raw}`);
  }
  return value;
}

export function loadStoryConfig(
  env: Record<string, string | undefined> = process.env,
): StoryConfig {
  const explicitDatabase = env["EF_STORY_DB"]?.trim();
  const pin = env["EF_STORY_PIN"]?.trim();
  if (pin && !validStoryPin(pin)) {
    throw Error("EF_STORY_PIN 必须是合法的 reading-<资源版本>-r<修订> 标签");
  }
  return {
    explicitDatabase: explicitDatabase ? resolve(explicitDatabase) : null,
    home: resolve(env["EF_STORY_HOME"]?.trim() || defaultStoryHome(env)),
    autoInstall: env["EF_STORY_AUTO_INSTALL"]?.trim() !== "0",
    updateHours:
      env["EF_STORY_UPDATE_HOURS"] === undefined
        ? DEFAULT_STORY_UPDATE_HOURS
        : Math.min(
            nonNegativeNumber(
              env["EF_STORY_UPDATE_HOURS"],
              "EF_STORY_UPDATE_HOURS",
            ),
            MAX_STORY_UPDATE_HOURS,
          ),
    pin: pin || null,
    githubToken: env["GITHUB_TOKEN"]?.trim() || null,
  };
}

// ---------------------------------------------------------------------------
// Optional artwork store configuration
// ---------------------------------------------------------------------------

export type ArtworkMode = "off" | "sync" | "ondemand";

export const DEFAULT_ARTWORK_GROUPS: readonly string[] = [
  "character",
  "sns",
  "reading",
];
export const DEFAULT_ARTWORK_CACHE_MB = 512;
/** 3.5 MiB raw cap -> ~4.89 MB Base64, safely below 5 MB cloud gateway ceilings. */
export const DEFAULT_ARTWORK_MAX_INLINE_BYTES = 3_670_016;
export const ARTWORK_LARGE_WARN_BYTES = 716_800;

export interface ArtworkConfig {
  /** `EF_ARTWORK_MODE`: off (default) | sync | ondemand (Stage B gated). */
  mode: ArtworkMode;
  /** `EF_ARTWORK_HOME`: independent artwork store root. */
  home: string;
  /** `EF_ARTWORK_GROUPS`: default subscribed artwork groups for first sync. */
  groups: string[];
  /** `EF_ARTWORK_ORIGINAL`: allow syncing and serving lossless PNG originals. */
  includeOriginal: boolean;
  /** `EF_ARTWORK_CACHE_MB`: evictable cache cap in MiB (does not cap explicit sync). */
  cacheMb: number;
  /** `EF_ARTWORK_MAX_INLINE_BYTES`: hard raw-byte limit for MCP ImageContent. */
  maxInlineBytes: number;
  /** `EF_ARTWORK_PIN`: process-level release tag pin (takes precedence over state.json). */
  pin: string | null;
  /** `GITHUB_TOKEN`: optional API rate-limit token for metadata discovery only. */
  githubToken: string | null;
}

const CANONICAL_ARTWORK_PIN_RE = /^artwork-([A-Za-z0-9._-]+)-r([1-9]\d*)$/;
const ARTWORK_GROUP_TOKEN_RE = /^[a-z][a-z0-9_]{0,31}$/;

function validArtworkPin(pin: string): boolean {
  const m = CANONICAL_ARTWORK_PIN_RE.exec(pin);
  if (!m?.[1] || !m[2]) return false;
  const revision = Number(m[2]);
  if (!Number.isSafeInteger(revision) || revision < 1) return false;
  const ranks = m[1].match(/\d+/g);
  return Boolean(ranks && ranks.every((d) => Number.isSafeInteger(Number(d))));
}

function parseArtworkMode(raw: string | undefined): ArtworkMode {
  const value = (raw ?? "off").trim().toLowerCase();
  if (value === "" || value === "off") return "off";
  if (value === "sync" || value === "ondemand") return value;
  throw Error(`EF_ARTWORK_MODE 必须是 off、sync 或 ondemand，收到：${raw}`);
}

function parseArtworkGroups(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") {
    return [...DEFAULT_ARTWORK_GROUPS];
  }
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    throw Error("EF_ARTWORK_GROUPS 不能为空");
  }
  const deduped: string[] = [];
  for (const item of items) {
    if (!ARTWORK_GROUP_TOKEN_RE.test(item)) {
      throw Error(`EF_ARTWORK_GROUPS 包含非法分组名：${item}`);
    }
    if (!deduped.includes(item)) deduped.push(item);
  }
  return deduped;
}

function parsePositiveIntEnv(
  raw: string | undefined,
  label: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw Error(`${label} 必须是整数，收到：${raw}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw Error(`${label} 必须在 ${min}–${max} 之间，收到：${raw}`);
  }
  return value;
}

export function loadArtworkConfig(
  env: Record<string, string | undefined> = process.env,
): ArtworkConfig {
  const pin = env["EF_ARTWORK_PIN"]?.trim();
  if (pin && !validArtworkPin(pin)) {
    throw Error(
      "EF_ARTWORK_PIN 必须是合法的 artwork-<资源版本>-r<修订> 标签",
    );
  }
  return {
    mode: parseArtworkMode(env["EF_ARTWORK_MODE"]),
    home: resolve(env["EF_ARTWORK_HOME"]?.trim() || defaultArtworkHome(env)),
    groups: parseArtworkGroups(env["EF_ARTWORK_GROUPS"]),
    includeOriginal: env["EF_ARTWORK_ORIGINAL"]?.trim() === "1",
    cacheMb: parsePositiveIntEnv(
      env["EF_ARTWORK_CACHE_MB"],
      "EF_ARTWORK_CACHE_MB",
      DEFAULT_ARTWORK_CACHE_MB,
      1,
      1024 * 1024,
    ),
    maxInlineBytes: parsePositiveIntEnv(
      env["EF_ARTWORK_MAX_INLINE_BYTES"],
      "EF_ARTWORK_MAX_INLINE_BYTES",
      DEFAULT_ARTWORK_MAX_INLINE_BYTES,
      1024,
      64 * 1024 * 1024,
    ),
    pin: pin || null,
    githubToken: env["GITHUB_TOKEN"]?.trim() || null,
  };
}

// ---------------------------------------------------------------------------
// Config object
// ---------------------------------------------------------------------------

export interface Config {
  /** Wiki API endpoint (EF_WIKI_ENDPOINT override or default). */
  wikiEndpoint: string;
  /** Referer header for wiki requests. */
  wikiReferer: string;
  /** User-Agent header for wiki requests. */
  wikiUserAgent: string;
  /** Transport selected via EF_TRANSPORT. */
  transport: Transport;
  /** HTTP port (when transport == http). */
  httpPort: number;
  /** HTTP host (when transport == http). */
  httpHost: string;
  /** Text snapshot store settings. */
  story: StoryConfig;
  /** Optional artwork asset store settings. */
  artwork: ArtworkConfig;
}

function parseHttpPortOptional(raw: string | undefined): number {
  try {
    return parseHttpPort(raw);
  } catch {
    return 3000;
  }
}

export function loadConfig(): Config {
  const transport = resolveTransport();
  return {
    wikiEndpoint: process.env["EF_WIKI_ENDPOINT"] ?? DEFAULT_WIKI_ENDPOINT,
    wikiReferer: process.env["EF_WIKI_REFERER"] ?? DEFAULT_WIKI_REFERER,
    wikiUserAgent: process.env["EF_WIKI_UA"] ?? DEFAULT_WIKI_UA,
    transport,
    httpPort:
      transport === "http"
        ? parseHttpPort(process.env["PORT"])
        : parseHttpPortOptional(process.env["PORT"]),
    httpHost: process.env["HOST"] ?? "0.0.0.0",
    story: loadStoryConfig(),
    artwork: loadArtworkConfig(),
  };
}

/** Settings of the previous data system that this version no longer reads. */
export const RETIRED_SETTINGS: readonly string[] = [
  "EF_DATA_PATH",
  "GITHUB_MIRRORS",
  "EF_MEMORY_BUDGET_MB",
];

/** Names of retired settings that are set, so startup can say they are ignored. */
export function retiredSettingsInUse(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return RETIRED_SETTINGS.filter((name) => (env[name] ?? "").trim() !== "");
}
