/**
 * Runtime configuration for Endfield-MCP.
 *
 * Three independent settings groups live here:
 *
 *   - The Wiki client. endfield.wiki.gg sits behind a WAF that rejects bare
 *     clients, so USER_AGENT / WIKI_REFERER / WIKI_ACCEPT are first-class.
 *   - The transport: stdio by default, stateless Streamable HTTP otherwise.
 *   - The text snapshot store (see `StoryConfig`). Game text arrives as
 *     verified snapshots published by the data pipeline; nothing is read
 *     from a game installation or a mirrored bundle.
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";

// ---------------------------------------------------------------------------
// Wiki endpoint constants
// ---------------------------------------------------------------------------

/**
 * Default MediaWiki API endpoint for the Endfield Talos Wiki.
 * endfield.wiki.gg runs MediaWiki 1.43.6; its WAF blocks bare/curl-like
 * User-Agents, so requests must carry a browser UA + Referer (see
 * endfieldWiki.ts).
 */
export const DEFAULT_WIKI_ENDPOINT = "https://endfield.wiki.gg/api.php";

/**
 * Referer sent with every wiki request. wiki.gg's WAF keyed on this during
 * probing — without it, api.php returns the "Blocked - wiki.gg" stub.
 */
export const DEFAULT_WIKI_REFERER = "https://endfield.wiki.gg/";

/**
 * Browser-style User-Agent. The WAF rejects the short bot UA we use for
 * GitHub; a realistic Chrome UA passes cleanly. Configurable via EF_WIKI_UA.
 */
export const DEFAULT_WIKI_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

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

export function loadStoryConfig(
  env: Record<string, string | undefined> = process.env,
): StoryConfig {
  const explicitDatabase = env["EF_STORY_DB"]?.trim();
  const pin = env["EF_STORY_PIN"]?.trim();
  if (pin && !/^reading-.+-r[1-9]\d*$/.test(pin)) {
    throw Error("EF_STORY_PIN 必须是 reading-<资源版本>-r<修订> 形式的标签");
  }
  return {
    explicitDatabase: explicitDatabase ? resolve(explicitDatabase) : null,
    home: resolve(env["EF_STORY_HOME"]?.trim() || defaultStoryHome(env)),
    autoInstall: env["EF_STORY_AUTO_INSTALL"]?.trim() !== "0",
    updateHours:
      env["EF_STORY_UPDATE_HOURS"] === undefined
        ? DEFAULT_STORY_UPDATE_HOURS
        : nonNegativeNumber(
            env["EF_STORY_UPDATE_HOURS"],
            "EF_STORY_UPDATE_HOURS",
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
}

export function loadConfig(): Config {
  return {
    wikiEndpoint: process.env["EF_WIKI_ENDPOINT"] ?? DEFAULT_WIKI_ENDPOINT,
    wikiReferer: process.env["EF_WIKI_REFERER"] ?? DEFAULT_WIKI_REFERER,
    wikiUserAgent: process.env["EF_WIKI_UA"] ?? DEFAULT_WIKI_UA,
    transport: resolveTransport(),
    httpPort: Number(process.env["PORT"] ?? 3000),
    httpHost: process.env["HOST"] ?? "0.0.0.0",
    story: loadStoryConfig(),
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
