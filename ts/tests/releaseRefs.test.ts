/**
 * Release tag routing tests for scripts/release-refs.ts.
 *
 * The script itself is exercised end to end by cd.yml; these cases pin the
 * accepted and refused tag forms and the dist-tag routing.
 */

import { describe, expect, it } from "bun:test";
import { parseReleaseTag } from "../scripts/release-refs";

describe("parseReleaseTag", () => {
  it("accepts stable tags and routes them to latest", () => {
    expect(parseReleaseTag("v0.5.0")).toEqual({
      version: "0.5.0",
      tag: "v0.5.0",
      prerelease: null,
      distTag: "latest",
    });
    expect(parseReleaseTag("v0.0.0")?.version).toBe("0.0.0");
  });

  it("accepts prerelease tags and derives the dist-tag", () => {
    expect(parseReleaseTag("v0.5.0-dev.0")).toMatchObject({
      version: "0.5.0-dev.0",
      prerelease: "dev.0",
      distTag: "dev",
    });
    expect(parseReleaseTag("v1.0.0-rc.2")?.distTag).toBe("rc");
    expect(parseReleaseTag("v1.0.0-beta")?.distTag).toBe("beta");
    expect(parseReleaseTag("v1.0.0-1")?.prerelease).toBe("1");
  });

  it("refuses non-tag strings and loose versions", () => {
    for (const tag of [
      "0.5.0",
      "main",
      "v0.5",
      "v0.5.0.1",
      "V0.5.0",
      "v0.5.0-",
      "release-0.5.0",
      "reading-fixture_1_main_1-r1",
    ]) {
      expect(parseReleaseTag(tag)).toBeNull();
    }
  });

  it("refuses build metadata and invalid SemVer forms", () => {
    for (const tag of [
      "v0.5.0+build.1",
      "v01.2.3",
      "v1.02.3",
      "v1.0.3-01",
      "v1.0.3-dev.",
      "v1.0.3-dev..0",
    ]) {
      expect(parseReleaseTag(tag)).toBeNull();
    }
  });
});
