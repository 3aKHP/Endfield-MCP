import { afterEach, describe, expect, test } from "bun:test";
import {
  formatCacheSummary,
  getCacheStats,
  recordCacheClear,
  resetCacheClearHistory,
} from "../src/data/cacheStats.js";
import { clearCharacterCaches } from "../src/data/characters.js";
import { clearStoryCaches } from "../src/data/story.js";
import { clearTextCaches } from "../src/data/texts.js";
import { clearWorldviewCaches } from "../src/data/worldview.js";
import {
  isPerfLogEnabled,
  summarizeToolArgs,
  withPerfLog,
  withTrackedDataTool,
} from "../src/tools/toolRuntime.js";

const origPerfEnv = process.env.EF_PERF_LOG;
const origStderrWrite = process.stderr.write.bind(process.stderr);

afterEach(() => {
  if (origPerfEnv === undefined) {
    delete process.env.EF_PERF_LOG;
  } else {
    process.env.EF_PERF_LOG = origPerfEnv;
  }
  process.stderr.write = origStderrWrite;
  resetCacheClearHistory();
});

describe("summarizeToolArgs", () => {
  test("redacts pattern and query strings to character length", () => {
    const out = summarizeToolArgs({
      pattern: "塔卫二.*源石",
      query: "Endfield",
      max_results: 30,
      lang: "CN",
    });
    expect(out).toContain("pattern=len:7");
    expect(out).toContain("query=len:8");
    expect(out).toContain("max_results=30");
    expect(out).toContain("lang=CN");
    expect(out).not.toContain("塔卫二");
    expect(out).not.toContain("Endfield");
  });

  test("returns '-' for empty or all-undefined args", () => {
    expect(summarizeToolArgs({})).toBe("-");
    expect(summarizeToolArgs({ a: undefined })).toBe("-");
  });
});

describe("withPerfLog", () => {
  test("stays silent when EF_PERF_LOG is unset", async () => {
    delete process.env.EF_PERF_LOG;
    expect(isPerfLogEnabled()).toBe(false);

    const lines: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    const handler = withPerfLog("ef_test_tool", async () => ({
      content: [{ type: "text", text: "ok" }],
    }));
    const res = await handler({ id: "chr_1" });
    expect(res.content[0]?.text).toBe("ok");
    expect(lines).toHaveLength(0);
  });

  test("writes structured memory and cache line to stderr when EF_PERF_LOG=1", async () => {
    process.env.EF_PERF_LOG = "1";
    expect(isPerfLogEnabled()).toBe(true);

    const lines: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    const handler = withPerfLog("ef_search_stories", async () => ({
      content: [{ type: "text", text: "hits" }],
    }));
    await handler({ pattern: "secret_query", max_results: 10 });

    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toContain("ef.perf:");
    expect(line).toContain("tool=ef_search_stories");
    expect(line).toContain("pattern=len:12");
    expect(line).not.toContain("secret_query");
    expect(line).toContain("rss=");
    expect(line).toContain("heap=");
    expect(line).toContain("ext=");
    expect(line).toContain("ab=");
    expect(line).toContain("cache=[");
  });

  test("withTrackedDataTool catches errors gracefully and still emits perf log", async () => {
    process.env.EF_PERF_LOG = "1";
    const lines: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    const handler = withTrackedDataTool(
      "ef_read_story",
      "story bundle",
      async () => {
        throw new Error("Dataset file not found");
      },
    );
    const res = await handler({ conv_key: "e1m1" });
    expect(res.content[0]?.text).toContain("story bundle数据缺失");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("tool=ef_read_story");
  });
});

describe("cacheStats", () => {
  test("reports unloaded caches without triggering loads", () => {
    clearTextCaches();
    clearCharacterCaches();
    clearStoryCaches();
    clearWorldviewCaches();

    const stats = getCacheStats();
    expect(stats.texts.languagesLoaded).toEqual([]);
    expect(stats.texts.totalEntries).toBe(0);
    expect(stats.characters.loaded).toBe(false);
    expect(stats.story.core.entriesLoaded).toBe(false);
    expect(stats.story.search.searchIndexLoaded).toBe(false);
    expect(stats.worldview.core.allItemsLoaded).toBe(false);
    expect(stats.worldview.search.corpusLoaded).toBe(false);

    const summary = formatCacheSummary(stats);
    expect(summary).toBe("texts=none chars=0 story=none wv=none");
  });

  test("tracks cache clear reasons by domain", () => {
    recordCacheClear("texts", "sync_update");
    recordCacheClear("story", "memory_budget");

    const stats = getCacheStats();
    expect(stats.lastCleared.texts?.reason).toBe("sync_update");
    expect(stats.lastCleared.story?.reason).toBe("memory_budget");
    expect(stats.lastCleared.worldview).toBeUndefined();
  });
});
