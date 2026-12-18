/**
 * The glue of `scripts/smoke-sync.ts`, offline: discovery picks the newest
 * published generation, downloads and verifies it through the production
 * installer into the store, and a repository without a `reading-` release is
 * reported as nothing found. The stdio leg itself needs a real snapshot and
 * is skipped here.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { GenerationStore } from "../../src/reading/store.js";
import { runSyncSmoke } from "../../scripts/smoke-sync.js";
import {
  buildPackage,
  offlineReleases,
  selectedVariant,
  tempDir,
} from "./helpers.js";

describe("smoke-sync", () => {
  const root = tempDir("ef-smoke-sync-test-");
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("installs the newest published generation into the store", async () => {
    const r1 = buildPackage(join(root, "r1"));
    const r2 = buildPackage(join(root, "r2"), {
      revision: 2,
      selected: selectedVariant(1),
    });
    const { fetcher } = offlineReleases({
      "reading-fixture_1_main_1-r1": join(root, "r1"),
      "reading-fixture_1_main_1-r2": join(root, "r2"),
    });
    const home = join(root, "home");
    const result = await runSyncSmoke({
      repo: "owner/name",
      home,
      entry: "unused",
      skipSmoke: true,
      fetcher,
      timeoutMs: 10_000,
    });
    expect(result.chosen).toBe("reading-fixture_1_main_1-r2");
    expect(result.installed?.tag).toBe("reading-fixture_1_main_1-r2");
    expect(result.installed?.snapshot).toBe(r2.snapshot);
    expect(result.smoke).toBeNull();
    expect((await new GenerationStore(home).current())?.snapshot).toBe(
      r2.snapshot,
    );
    expect(r1.snapshot).not.toBe(r2.snapshot);
  });

  test("a repository without a reading release is nothing found", async () => {
    buildPackage(join(root, "data"));
    const { fetcher } = offlineReleases({
      "data-initial_1_main_1": join(root, "data"),
    });
    const result = await runSyncSmoke({
      repo: "owner/name",
      home: join(root, "empty-home"),
      entry: "unused",
      skipSmoke: true,
      fetcher,
      timeoutMs: 10_000,
    });
    expect(result.chosen).toBeNull();
    expect(result.installed).toBeNull();
    expect(result.smoke).toBeNull();
    expect(result.skipped).toEqual([
      { tag: "data-initial_1_main_1", reason: "不是 reading- 系列标签" },
    ]);
  });
});
