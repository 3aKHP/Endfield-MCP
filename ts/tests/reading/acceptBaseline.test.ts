/**
 * Baseline loading of the acceptance gate: a missing, unreadable or
 * malformed baseline is reported instead of silently skipping the
 * comparison, and only a file of the expected shape loads.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadBaseline } from "../../scripts/reading-accept.js";

let root: string;

/** Every section the comparison reads, as empty stand-ins. */
const sections = {
  package: {},
  catalog: {},
  missions: {},
  questions: {},
  search: {},
  timeline: {},
  character: {},
  document: {},
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ef-accept-base-"));
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "good.json"),
    JSON.stringify({ ...sections, tools: [] }),
  );
  writeFileSync(join(root, "broken.json"), '{"package": {');
  writeFileSync(join(root, "shape.json"), '{"package": {}, "tools": []}');
  writeFileSync(join(root, "array.json"), "[]");
  writeFileSync(join(root, "notools.json"), JSON.stringify(sections));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("gate baseline loading", () => {
  test("a missing file is reported", () => {
    const path = join(root, "absent.json");
    const r = loadBaseline(path);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(path);
  });

  test("an unreadable file is reported", () => {
    const path = join(root, "nope");
    mkdirSync(path);
    const r = loadBaseline(path);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("cannot be read");
  });

  test("invalid JSON is reported", () => {
    const r = loadBaseline(join(root, "broken.json"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("not valid JSON");
  });

  test("a JSON value of another shape is reported", () => {
    const r = loadBaseline(join(root, "array.json"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("is not a baseline");
  });

  test("a missing section is reported", () => {
    const r = loadBaseline(join(root, "shape.json"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("is not a baseline");
  });

  test("a missing tool list is reported", () => {
    const r = loadBaseline(join(root, "notools.json"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("is not a baseline");
  });

  test("a baseline of the expected shape loads", () => {
    const r = loadBaseline(join(root, "good.json"));
    expect(r.ok).toBe(true);
  });
});
