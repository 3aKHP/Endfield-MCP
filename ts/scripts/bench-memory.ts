/**
 * Heavy-query memory benchmark for Endfield-MCP (Issue #23).
 *
 * Reproduces cold-start, warm-repeat, and concurrent-burst memory footprints
 * against real mirror data, and runs an A/B comparison of `readJsonInt64Safe`
 * vs plain `readJson` on `i18n/CN.json`.
 *
 * Usage:
 *   EF_DATA_PATH=/path/to/endfield bun run ts/scripts/bench-memory.ts
 *   bun run ts/scripts/bench-memory.ts --sync-tmp
 *   bun run ts/scripts/bench-memory.ts --threshold-mb 450 --concurrency 8
 *
 * Not part of `bun test` — requires real dataset files on disk.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import {
  formatCacheSummary,
  getCacheStats,
  recordCacheClear,
} from "../src/data/cacheStats.js";
import {
  bindCharacterStore,
  clearCharacterCaches,
  listCharacters,
} from "../src/data/characters.js";
import {
  archiveSpecForDataset,
  GAMEDATA_TABLES,
  STORY_CN,
  WORLDVIEW,
} from "../src/data/datasets.js";
import { DirectoryStore } from "../src/data/stores.js";
import {
  bindStoryStore,
  clearStoryCaches,
  listStoryChapters,
  listStories,
  readStory,
  searchStories,
} from "../src/data/story.js";
import { syncReleaseArchive } from "../src/data/sync.js";
import { bindTextStore, clearTextCaches } from "../src/data/texts.js";
import {
  bindWorldviewStore,
  clearWorldviewCaches,
  searchWorldview,
} from "../src/data/worldview.js";

const MIB = 1024 * 1024;

interface CliOptions {
  thresholdMb: number | null;
  concurrency: number;
  syncTmp: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  let thresholdMb: number | null = null;
  let concurrency = 8;
  let syncTmp = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--threshold-mb" && argv[i + 1]) {
      thresholdMb = Number(argv[++i]);
    } else if (arg === "--concurrency" && argv[i + 1]) {
      concurrency = Math.max(1, Number(argv[++i]) || 8);
    } else if (arg === "--sync-tmp") {
      syncTmp = true;
    }
  }
  return { thresholdMb, concurrency, syncTmp };
}

function toMiB(bytes: number): number {
  return bytes / MIB;
}

function fmtMiB(bytes: number): string {
  return `${toMiB(bytes).toFixed(1)} MiB`;
}

function forceGc(): void {
  if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
    Bun.gc(true);
  }
}

interface SampledRun {
  label: string;
  elapsedMs: number;
  beforeRss: number;
  afterRss: number;
  peakRss: number;
  peakHeap: number;
  peakExt: number;
  peakAb: number;
  detail: string;
}

async function measureScenario(
  label: string,
  fn: () => Promise<string> | string,
): Promise<SampledRun> {
  const before = process.memoryUsage();
  let peakRss = before.rss;
  let peakHeap = before.heapUsed;
  let peakExt = before.external;
  let peakAb = before.arrayBuffers;

  const sample = () => {
    const m = process.memoryUsage();
    if (m.rss > peakRss) peakRss = m.rss;
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
    if (m.external > peakExt) peakExt = m.external;
    if (m.arrayBuffers > peakAb) peakAb = m.arrayBuffers;
  };

  const timer = setInterval(sample, 10);
  const start = performance.now();
  let detail = "";
  try {
    detail = await fn();
    sample();
  } finally {
    clearInterval(timer);
  }
  const elapsedMs = performance.now() - start;
  const after = process.memoryUsage();
  return {
    label,
    elapsedMs,
    beforeRss: before.rss,
    afterRss: after.rss,
    peakRss,
    peakHeap,
    peakExt,
    peakAb,
    detail,
  };
}

function clearAllCaches(): void {
  clearTextCaches();
  clearCharacterCaches();
  clearStoryCaches();
  clearWorldviewCaches();
  recordCacheClear("texts", "manual");
  recordCacheClear("characters", "manual");
  recordCacheClear("story", "manual");
  recordCacheClear("worldview", "manual");
  forceGc();
}

function readCgroupPeak(): string | null {
  try {
    const raw = readFileSync("/sys/fs/cgroup/memory.peak", "utf-8").trim();
    const bytes = Number(raw);
    return Number.isFinite(bytes) ? fmtMiB(bytes) : raw;
  } catch {
    return null;
  }
}

async function resolveDataRoot(syncTmp: boolean): Promise<{
  root: string;
  cleanup: () => void;
}> {
  if (syncTmp) {
    const tmpRoot = mkdtempSync(join(tmpdir(), "ef-bench-"));
    const archives = join(tmpRoot, "archives");
    console.log(`[bench] Syncing all 3 datasets into temp root: ${tmpRoot}`);
    for (const [label, ds, sub] of [
      ["tables", GAMEDATA_TABLES, tmpRoot],
      ["story", STORY_CN, join(tmpRoot, "story")],
      ["worldview", WORLDVIEW, join(tmpRoot, "worldview")],
    ] as const) {
      const spec = archiveSpecForDataset(ds, join(archives, ds.assetName), sub);
      const res = await syncReleaseArchive(spec);
      console.log(`  - ${label}: ${res.status} (${res.commitSha ?? "n/a"})`);
      if (res.status === "no_data") {
        throw new Error(`Failed to sync ${label}: ${res.error ?? "no_data"}`);
      }
    }
    return {
      root: tmpRoot,
      cleanup: () => rmSync(tmpRoot, { recursive: true, force: true }),
    };
  }

  const cfg = loadConfig();
  return { root: cfg.dataPath, cleanup: () => {} };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { root, cleanup } = await resolveDataRoot(opts.syncTmp);

  try {
    const tablesDir = root;
    const storyDir = join(root, "story");
    const worldviewDir = join(root, "worldview");

    const hasTables = existsSync(join(tablesDir, "tables/CharacterTable.json"));
    const hasStory = existsSync(join(storyDir, "index.json"));
    const hasWorldview = existsSync(join(worldviewDir, "RichContentTable.json"));

    console.log(`\n=== Endfield-MCP Memory Benchmark ===`);
    console.log(`Data root: ${root}`);
    console.log(
      `Datasets: tables=${hasTables} story=${hasStory} worldview=${hasWorldview}`,
    );
    console.log(`Concurrency: ${opts.concurrency}`);
    if (!hasTables) {
      console.error(
        "ERROR: tables dataset not found. Set EF_DATA_PATH or pass --sync-tmp.",
      );
      process.exit(1);
    }

    const tablesStore = new DirectoryStore(tablesDir);
    const storyStore = new DirectoryStore(storyDir);
    const worldviewStore = new DirectoryStore(worldviewDir);

    bindTextStore(tablesStore);
    bindCharacterStore(tablesStore);
    if (hasStory) bindStoryStore(storyStore);
    if (hasWorldview) bindWorldviewStore(worldviewStore);

    const rows: SampledRun[] = [];

    // 1. A/B experiment: i18n/CN.json readJsonInt64Safe vs plain readJson
    forceGc();
    let int64Keys = 0;
    let plainKeys = 0;
    rows.push(
      await measureScenario("A/B i18n CN: readJsonInt64Safe", () => {
        const raw = tablesStore.readJsonInt64Safe<Record<string, string>>(
          "i18n/CN.json",
        );
        int64Keys = Object.keys(raw).length;
        return `${int64Keys} keys`;
      }),
    );
    forceGc();
    rows.push(
      await measureScenario("A/B i18n CN: plain readJson", () => {
        const raw = tablesStore.readJson<Record<string, string>>("i18n/CN.json");
        plainKeys = Object.keys(raw).length;
        return `${plainKeys} keys (match=${plainKeys === int64Keys})`;
      }),
    );

    // 2. Cold sequential warm-up across domains
    clearAllCaches();
    rows.push(
      await measureScenario("Cold: listCharacters(CN)", () => {
        const list = listCharacters("CN");
        return `${list.length} chars`;
      }),
    );
    rows.push(
      await measureScenario("Cold: listCharacters(EN)", () => {
        const list = listCharacters("EN");
        return `${list.length} chars`;
      }),
    );

    let sampleConvKey: string | null = null;
    if (hasStory) {
      rows.push(
        await measureScenario("Cold: searchStories('管理员')", () => {
          const hits = searchStories("管理员", 30);
          return `${hits.length} hits`;
        }),
      );
      const chapters = listStoryChapters();
      const firstChapter = chapters[0]?.chapterId;
      if (firstChapter) {
        sampleConvKey = listStories(firstChapter)[0]?.key ?? null;
      }
      if (sampleConvKey) {
        const key = sampleConvKey;
        rows.push(
          await measureScenario(`Cold: readStory(${key})`, () => {
            const s = readStory(key);
            return `${s?.lines.length ?? 0} lines`;
          }),
        );
      }
    }

    if (hasWorldview) {
      rows.push(
        await measureScenario("Cold: searchWorldview('源石')", () => {
          const hits = searchWorldview("源石", 30);
          return `${hits.length} hits`;
        }),
      );
    }

    // 3. Warm repeat
    rows.push(
      await measureScenario("Warm: all heavy queries x1", () => {
        const c = listCharacters("CN").length;
        const s = hasStory ? searchStories("管理员", 30).length : 0;
        const w = hasWorldview ? searchWorldview("源石", 30).length : 0;
        return `c=${c} s=${s} w=${w}`;
      }),
    );

    // 4. Concurrent cold burst (closest to production 873 MiB spike)
    clearAllCaches();
    rows.push(
      await measureScenario(
        `Concurrent cold burst (x${opts.concurrency})`,
        async () => {
          const tasks = Array.from({ length: opts.concurrency }, (_, i) =>
            Promise.resolve().then(() => {
              const mod = i % 4;
              if (mod === 0) return listCharacters("CN").length;
              if (mod === 1) return listCharacters("EN").length;
              if (mod === 2 && hasStory) return searchStories("管理员", 30).length;
              if (hasWorldview) return searchWorldview("源石", 30).length;
              return listCharacters("CN").length;
            }),
          );
          const res = await Promise.all(tasks);
          return `done=${res.length}`;
        },
      ),
    );

    // 5. Concurrent warm burst
    rows.push(
      await measureScenario(
        `Concurrent warm burst (x${opts.concurrency})`,
        async () => {
          const tasks = Array.from({ length: opts.concurrency }, (_, i) =>
            Promise.resolve().then(() => {
              const mod = i % 4;
              if (mod === 0) return listCharacters("CN").length;
              if (mod === 1 && hasStory) return searchStories("管理员", 30).length;
              if (mod === 2 && hasWorldview) return searchWorldview("源石", 30).length;
              if (sampleConvKey) return readStory(sampleConvKey)?.lines.length ?? 0;
              return listCharacters("EN").length;
            }),
          );
          const res = await Promise.all(tasks);
          return `done=${res.length}`;
        },
      ),
    );

    console.log("");
    console.log(
      `${"Scenario".padEnd(36)} | ${"ms".padStart(7)} | ${"Peak RSS".padStart(10)} | ${"After RSS".padStart(10)} | ${"Peak Heap".padStart(10)} | ${"Peak Ext".padStart(9)} | Detail`,
    );
    console.log("-".repeat(110));
    let maxPeakRss = 0;
    for (const r of rows) {
      if (r.peakRss > maxPeakRss) maxPeakRss = r.peakRss;
      console.log(
        `${r.label.padEnd(36)} | ${r.elapsedMs.toFixed(1).padStart(7)} | ${fmtMiB(r.peakRss).padStart(10)} | ${fmtMiB(r.afterRss).padStart(10)} | ${fmtMiB(r.peakHeap).padStart(10)} | ${fmtMiB(r.peakExt).padStart(9)} | ${r.detail}`,
      );
    }

    const finalMem = process.memoryUsage();
    console.log("");
    console.log(`Cache summary: ${formatCacheSummary(getCacheStats())}`);
    console.log(
      `Overall peak RSS: ${fmtMiB(maxPeakRss)} | Steady RSS: ${fmtMiB(finalMem.rss)} | Heap: ${fmtMiB(finalMem.heapUsed)} | Ext: ${fmtMiB(finalMem.external)} | AB: ${fmtMiB(finalMem.arrayBuffers)}`,
    );
    const cgPeak = readCgroupPeak();
    if (cgPeak) console.log(`cgroup memory.peak: ${cgPeak}`);

    if (opts.thresholdMb !== null) {
      const peakMb = toMiB(maxPeakRss);
      if (peakMb > opts.thresholdMb) {
        console.error(
          `FAIL: peak RSS ${peakMb.toFixed(1)} MiB exceeded threshold ${opts.thresholdMb} MiB.`,
        );
        process.exit(1);
      }
      console.log(
        `PASS: peak RSS ${peakMb.toFixed(1)} MiB <= threshold ${opts.thresholdMb} MiB.`,
      );
    }
  } finally {
    cleanup();
  }
}

await main();
