import { describe, expect, test } from "bun:test";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  LEGACY_DATA_PATH,
  DEFAULT_STORY_HOME,
  MAX_STORY_UPDATE_HOURS,
  loadStoryConfig,
} from "../../src/config.js";

// Each case passes its own environment record; nothing here reads process.env
// through the function under test, so cases cannot leak into each other.
describe("text snapshot configuration", () => {
  test("defaults keep the store beside, not inside, the old data directory", () => {
    const cfg = loadStoryConfig({});
    expect(cfg).toEqual({
      explicitDatabase: null,
      home: DEFAULT_STORY_HOME,
      autoInstall: true,
      updateHours: 24,
      pin: null,
      githubToken: null,
    });
    expect(dirname(cfg.home)).toBe(dirname(LEGACY_DATA_PATH));
    expect(basename(cfg.home)).not.toBe(basename(LEGACY_DATA_PATH));
  });

  test("EF_DATA_PATH and mirror settings never move the store", () => {
    const cfg = loadStoryConfig({
      EF_DATA_PATH: "/somewhere/old/data",
      GITHUB_MIRRORS: "https://mirror.example",
      EF_MCP_ROOT: "/app",
    });
    // The Docker convention keeps both inside the mounted volume, apart.
    // The store home is always an absolute, resolved path, which reads
    // differently on Windows: expect it resolved rather than spelt out.
    const volume = resolve("/data/endfield");
    expect(cfg.home).toBe(join(volume, "reading"));
    expect(cfg.home.startsWith(join(volume, "data"))).toBe(false);
  });

  test("explicit paths are resolved and switches are honored", () => {
    const cfg = loadStoryConfig({
      EF_STORY_DB: "snapshots/current/endfield.sqlite",
      EF_STORY_HOME: "/var/lib/example/reading",
      EF_STORY_AUTO_INSTALL: "0",
      EF_STORY_UPDATE_HOURS: "0",
      EF_STORY_PIN: "reading-initial_9-1_main_10-0-r7",
      GITHUB_TOKEN: " token ",
    });
    expect(isAbsolute(cfg.explicitDatabase!)).toBe(true);
    expect(cfg.home).toBe(resolve("/var/lib/example/reading"));
    expect(cfg.autoInstall).toBe(false);
    expect(cfg.updateHours).toBe(0);
    expect(cfg.pin).toBe("reading-initial_9-1_main_10-0-r7");
    expect(cfg.githubToken).toBe("token");
    expect(loadStoryConfig({ EF_STORY_DB: "  " }).explicitDatabase).toBeNull();
    expect(loadStoryConfig({ EF_STORY_UPDATE_HOURS: "0.5" }).updateHours).toBe(
      0.5,
    );
  });

  test("invalid values fail fast with a message naming the variable", () => {
    expect(() => loadStoryConfig({ EF_STORY_UPDATE_HOURS: "daily" })).toThrow(
      "EF_STORY_UPDATE_HOURS",
    );
    expect(() => loadStoryConfig({ EF_STORY_UPDATE_HOURS: "-1" })).toThrow(
      "EF_STORY_UPDATE_HOURS",
    );
    expect(() => loadStoryConfig({ EF_STORY_PIN: "latest" })).toThrow(
      "EF_STORY_PIN",
    );
    expect(() =>
      loadStoryConfig({ EF_STORY_PIN: "data-initial_1_main_1" }),
    ).toThrow("EF_STORY_PIN");
    expect(() => loadStoryConfig({ EF_STORY_PIN: "reading-a-r0" })).toThrow(
      "EF_STORY_PIN",
    );
  });

  test("a huge update period is clamped to what a timer can schedule", () => {
    // Past 2^31 - 1 ms setInterval overflows and would fire immediately.
    expect(loadStoryConfig({ EF_STORY_UPDATE_HOURS: "600000" }).updateHours).toBe(
      MAX_STORY_UPDATE_HOURS,
    );
    expect(loadStoryConfig({ EF_STORY_UPDATE_HOURS: "596" }).updateHours).toBe(
      596,
    );
    expect(loadStoryConfig({ EF_STORY_UPDATE_HOURS: "0" }).updateHours).toBe(0);
  });
});
