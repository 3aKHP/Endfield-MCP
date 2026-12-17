import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_MEMORY_BUDGET_MB,
  enforceMemoryBudget,
  resolveMemoryBudgetMb,
} from "../src/data/cacheBudget.js";
import {
  formatCacheSummary,
  getCacheStats,
  recordCacheClear,
  resetCacheClearHistory,
} from "../src/data/cacheStats.js";
import { clearCharacterCaches } from "../src/data/characters.js";
import type { JsonStore } from "../src/data/stores.js";
import { clearStoryCaches } from "../src/data/story.js";
import {
  bindTextStore,
  clearTextCaches,
  evictLanguageIndex,
  evictNonDefaultLanguages,
  resolveText,
} from "../src/data/texts.js";
import { clearWorldviewCaches } from "../src/data/worldview.js";
import {
  isPerfLogEnabled,
  summarizeToolArgs,
  withPerfLog,
  withTrackedDataTool,
} from "../src/tools/toolRuntime.js";

const origPerfEnv = process.env.EF_PERF_LOG;
const origBudgetEnv = process.env.EF_MEMORY_BUDGET_MB;
const origStderrWrite = process.stderr.write.bind(process.stderr);

afterEach(() => {
  if (origPerfEnv === undefined) {
    delete process.env.EF_PERF_LOG;
  } else {
    process.env.EF_PERF_LOG = origPerfEnv;
  }
  if (origBudgetEnv === undefined) {
    delete process.env.EF_MEMORY_BUDGET_MB;
  } else {
    process.env.EF_MEMORY_BUDGET_MB = origBudgetEnv;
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

function makeFakeI18nStore(): JsonStore {
  const files: Record<string, unknown> = {
    "i18n/CN.json": { "-7078064683023630592": "管理员", "100": "佩丽卡" },
    "i18n/EN.json": { "-7078064683023630592": "Endministrator", "100": "Perlica" },
  };
  return {
    exists: (p) => p in files,
    readJson: <T>(p: string) => structuredClone(files[p]) as T,
    readJsonInt64Safe: <T>(p: string) => structuredClone(files[p]) as T,
    listFiles: () => Object.keys(files),
    describe: () => "FakeI18nStore",
  };
}

describe("cacheBudget and language eviction", () => {
  test("resolveMemoryBudgetMb handles default, numeric, zero, and invalid values", () => {
    delete process.env.EF_MEMORY_BUDGET_MB;
    expect(resolveMemoryBudgetMb()).toBe(DEFAULT_MEMORY_BUDGET_MB);

    process.env.EF_MEMORY_BUDGET_MB = "512";
    expect(resolveMemoryBudgetMb()).toBe(512);

    process.env.EF_MEMORY_BUDGET_MB = "0";
    expect(resolveMemoryBudgetMb()).toBe(0);

    process.env.EF_MEMORY_BUDGET_MB = "not-a-number";
    expect(resolveMemoryBudgetMb()).toBe(DEFAULT_MEMORY_BUDGET_MB);
  });

  test("evictNonDefaultLanguages drops EN while keeping default CN resident", () => {
    bindTextStore(makeFakeI18nStore());
    expect(resolveText({ id: "-7078064683023630592", text: "" }, "CN")).toBe("管理员");
    expect(resolveText({ id: "-7078064683023630592", text: "" }, "EN")).toBe(
      "Endministrator",
    );
    expect(getCacheStats().texts.languagesLoaded).toEqual(["CN", "EN"]);

    const evicted = evictNonDefaultLanguages();
    expect(evicted).toEqual(["EN"]);
    expect(getCacheStats().texts.languagesLoaded).toEqual(["CN"]);
    expect(evictLanguageIndex("EN")).toBe(false);
    expect(evictLanguageIndex("CN")).toBe(true);
    expect(getCacheStats().texts.languagesLoaded).toEqual([]);
  });

  test("enforceMemoryBudget skips when under budget or disabled, evicts when over", () => {
    bindTextStore(makeFakeI18nStore());
    resolveText({ id: "100", text: "" }, "CN");
    resolveText({ id: "100", text: "" }, "EN");

    const disabled = enforceMemoryBudget(1024 * 1024 * 1024, 0);
    expect(disabled.triggered).toBe(false);

    const under = enforceMemoryBudget(100 * 1024 * 1024, 384);
    expect(under.triggered).toBe(false);
    expect(getCacheStats().texts.languagesLoaded).toEqual(["CN", "EN"]);

    const lines: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    const over = enforceMemoryBudget(500 * 1024 * 1024, 384);
    expect(over.triggered).toBe(true);
    expect(over.evicted).toContain("texts:EN");
    expect(getCacheStats().texts.languagesLoaded).toEqual(["CN"]);
    expect(getCacheStats().lastCleared.texts?.reason).toBe("memory_budget");
    expect(lines.some((l) => l.includes("ef.memory:"))).toBe(true);
  });
});
