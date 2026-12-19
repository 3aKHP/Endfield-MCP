import { afterAll, describe, expect, test } from "bun:test";
import {
  REGEX_BUDGET_MS,
  REGEX_CONCURRENCY,
  REGEX_MAX_LENGTH,
  checkPattern,
  searchRegex,
} from "../../src/reading/regexSearch.js";
import { SnapshotReader } from "../../src/reading/reader.js";
import { searchWords } from "../../src/reading/words.js";
import { openPackage, rmTemp, tempDir } from "./helpers.js";
import { CATASTROPHIC_BODY, K, synthetic } from "./synthetic.js";

// The regex search runs in a worker under a time budget. Bun's regex engine
// cuts off classic catastrophic backtracking by itself, so the slow case
// here is a very long body that a simple pattern has to rescan from every
// position; real snapshots may not contain such a text.
const dir = tempDir("ef-regex-");
const r: SnapshotReader = (await openPackage(dir, { mutate: synthetic }))
  .reader;
afterAll(() => {
  r.close();
  rmTemp(dir);
});

const scan = (
  query: string,
  extra: Partial<Parameters<typeof searchRegex>[1]> = {},
  budgetMs?: number,
) =>
  searchRegex(
    r.db,
    { query, lang: "CN", offset: 0, limit: 20, ...extra },
    budgetMs,
  );
/** A scan over the long body that takes seconds without the budget. */
const slow = (budgetMs: number) =>
  searchRegex(
    r.db,
    { query: "a+b", lang: "TH", offset: 0, limit: 5 },
    budgetMs,
  );
const keys = (rows: Array<{ k: string }>) => rows.map((x) => x.k);

describe("bounded regex search", () => {
  test("matches by pattern with the same domain and speaker filters", async () => {
    expect(keys((await scan("^合成台词")).rows)).toEqual([
      K.line1,
      K.line2,
      K.line3,
    ]);
    expect(keys((await scan("台词[一二三]$", { kind: "dlg" })).rows)).toEqual([
      K.line2,
      K.line3,
    ]);
    expect(keys((await scan("^(?!合成).*台词")).rows)).toEqual([]);
    expect(keys((await scan("台词", { speaker: "测试员" })).rows)).toEqual([
      K.line3,
      K.line4,
    ]);
    expect(keys((await scan("SYNTHETIC")).rows)).toEqual([]);
    const english = await searchRegex(r.db, {
      query: "line (one|three)",
      lang: "EN",
      offset: 0,
      limit: 20,
    });
    expect(keys(english.rows)).toEqual([K.line1, K.line3]);
  });

  test("pages continue without repeating or skipping", async () => {
    const every: string[] = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const page = await searchRegex(r.db, {
        query: "^合成",
        lang: "CN",
        offset,
        limit: 4,
      });
      expect(page.offset).toBe(offset);
      every.push(...keys(page.rows));
      pages++;
      if (page.next === null) break;
      expect(page.rows).toHaveLength(4);
      offset = page.next;
    }
    expect(pages).toBeGreaterThan(2);
    expect(new Set(every).size).toBe(every.length);
    const all = r.db
      .query<{ k: string; body: string }, []>(
        "select k,body from words where lang='CN' order by k",
      )
      .all()
      .filter((row) => /^合成/i.test(row.body))
      .map((row) => row.k);
    expect(every).toEqual(all);
    // The anchored pattern is stricter than a substring search of the same text.
    expect(all.length).toBeLessThan(
      searchWords(r.db, { query: "合成", lang: "CN", offset: 0, limit: 100 })
        .rows.length,
    );
    // A page past the last match is empty, not an error.
    expect(
      (
        await searchRegex(r.db, {
          query: "^合成",
          lang: "CN",
          offset: every.length + 10,
          limit: 4,
        })
      ).rows,
    ).toEqual([]);
  });

  test("a scan that does not finish in time is cut off within its budget", async () => {
    expect(CATASTROPHIC_BODY).toMatch(/^a{150000}$/);
    const started = performance.now();
    await expect(slow(400)).rejects.toThrow(/时间预算/);
    // The worker's start-up aside, the answer comes soon after the budget.
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(400 + 2500);
    expect(REGEX_BUDGET_MS).toBeGreaterThanOrEqual(400);
    // The next scan is not affected by the one that was terminated.
    expect(keys((await scan("^合成台词")).rows)).toHaveLength(3);
  });

  test("other work on the main thread is not held up by a running scan", async () => {
    let settled = false;
    const pending = slow(1500).finally(() => {
      settled = true;
    });
    await Bun.sleep(100);
    expect(settled).toBe(false);
    const started = performance.now();
    expect(
      searchWords(r.db, { query: "合成台词", lang: "CN", offset: 0, limit: 20 })
        .rows,
    ).toHaveLength(3);
    expect(performance.now() - started).toBeLessThan(200);
    // Whether the scan is then cut off is what the tests above assert; on one
    // Windows CI run it ran to its natural end after the budget had passed,
    // so this test does not depend on it. A cut-off is still the budget's
    // own message.
    await pending.catch((err: unknown) => {
      expect(String(err)).toMatch(/时间预算/);
    });
  });

  test("no more scans run at once than the limit allows", async () => {
    const cutOff = () =>
      slow(2500).then(
        () => "resolved",
        () => "cut off",
      );
    const running = Array.from({ length: REGEX_CONCURRENCY }, cutOff);
    await expect(slow(2500)).rejects.toThrow(/繁忙/);
    await expect(slow(2500)).rejects.toThrow(/繁忙/);
    // The limit caps work in flight; it is not a permanent lock.
    expect(await Promise.all(running)).toEqual(
      Array(REGEX_CONCURRENCY).fill("cut off"),
    );
    expect(keys((await scan("^合成台词")).rows)).toHaveLength(3);
  });

  test("invalid and over-long patterns are refused before anything is scanned", async () => {
    await expect(scan("([")).rejects.toThrow(/无效/);
    await expect(scan("   ")).rejects.toThrow(/分页参数|不能为空/);
    await expect(scan("a".repeat(REGEX_MAX_LENGTH + 1))).rejects.toThrow(
      /过长/,
    );
    expect(() => checkPattern("a".repeat(REGEX_MAX_LENGTH))).not.toThrow();
    await expect(scan("x", { offset: -1 })).rejects.toThrow(/分页参数/);
    await expect(scan("x", { limit: 0 })).rejects.toThrow(/分页参数/);
  });
});
