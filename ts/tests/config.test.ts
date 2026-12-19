/**
 * Config layer tests.
 *
 * Verifies env-var overrides and transport selection. Cases restore
 * process.env after each test, so nothing leaks between them. Text snapshot
 * settings are covered in tests/reading/storyConfig.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  loadConfig,
  resolveTransport,
  retiredSettingsInUse,
} from "../src/config.js";

const ENV_KEYS = [
  "EF_DATA_PATH",
  "EF_STORY_DB",
  "EF_STORY_HOME",
  "EF_STORY_AUTO_INSTALL",
  "EF_STORY_UPDATE_HOURS",
  "EF_STORY_PIN",
  "EF_WIKI_ENDPOINT",
  "EF_WIKI_UA",
  "EF_WIKI_REFERER",
  "EF_TRANSPORT",
  "PORT",
  "HOST",
  "GITHUB_MIRRORS",
  "GITHUB_TOKEN",
  "EF_MCP_ROOT",
];

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("loadConfig defaults", () => {
  it("uses the default wiki endpoint", () => {
    const cfg = loadConfig();
    expect(cfg.wikiEndpoint).toBe("https://endfield.wiki.gg/api.php");
  });

  it("uses a descriptive bot default User-Agent with the project URL", () => {
    const cfg = loadConfig();
    expect(cfg.wikiUserAgent).toMatch(
      /^endfield-mcp\/\S+ \(\+https:\/\/github\.com\/3aKHP\/EndField-MCP\)$/,
    );
  });

  it("uses the wiki root as default Referer", () => {
    const cfg = loadConfig();
    expect(cfg.wikiReferer).toBe("https://endfield.wiki.gg/");
  });

  it("defaults to stdio transport", () => {
    const cfg = loadConfig();
    expect(cfg.transport).toBe("stdio");
  });
});

describe("loadConfig env overrides", () => {
  it("honors EF_WIKI_ENDPOINT", () => {
    process.env["EF_WIKI_ENDPOINT"] = "https://mirror.example/api.php";
    const cfg = loadConfig();
    expect(cfg.wikiEndpoint).toBe("https://mirror.example/api.php");
  });

  it("honors EF_WIKI_UA", () => {
    process.env["EF_WIKI_UA"] = "TestBot/1.0";
    const cfg = loadConfig();
    expect(cfg.wikiUserAgent).toBe("TestBot/1.0");
  });

  it("honors PORT and HOST for HTTP transport", () => {
    process.env["PORT"] = "8080";
    process.env["HOST"] = "127.0.0.1";
    const cfg = loadConfig();
    expect(cfg.httpPort).toBe(8080);
    expect(cfg.httpHost).toBe("127.0.0.1");
  });
});

describe("resolveTransport", () => {
  it("returns stdio by default", () => {
    expect(resolveTransport()).toBe("stdio");
  });

  it("returns http for EF_TRANSPORT=http", () => {
    process.env["EF_TRANSPORT"] = "http";
    expect(resolveTransport()).toBe("http");
  });

  it("returns http for EF_TRANSPORT=streamable-http", () => {
    process.env["EF_TRANSPORT"] = "streamable-http";
    expect(resolveTransport()).toBe("http");
  });

  it("is case-insensitive", () => {
    process.env["EF_TRANSPORT"] = "HTTP";
    expect(resolveTransport()).toBe("http");
  });

  it("falls back to stdio on unknown value", () => {
    process.env["EF_TRANSPORT"] = "weird";
    expect(resolveTransport()).toBe("stdio");
  });
});

describe("retired settings", () => {
  it("names the settings of the previous data system that are still set", () => {
    expect(retiredSettingsInUse({})).toEqual([]);
    expect(
      retiredSettingsInUse({
        EF_DATA_PATH: "/x",
        GITHUB_MIRRORS: " ",
        EF_MEMORY_BUDGET_MB: "",
      }),
    ).toEqual(["EF_DATA_PATH"]);
  });
});
