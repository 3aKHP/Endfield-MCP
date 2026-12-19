/**
 * Validate a release tag against the package version and resolve the
 * publishing routes (npm dist-tag, prerelease flag).
 *
 * Usage (from the package directory):
 *   bun run scripts/release-refs.ts --tag v0.5.0        # local check
 *   bun run scripts/release-refs.ts                      # reads GITHUB_REF_NAME
 *
 * Rules (docs/dev/WORKFLOW.md §2/§6): a release is published from a bare
 * `v` tag on `main`. Accepted forms are strict full SemVer without build
 * metadata — `vX.Y.Z` and `vX.Y.Z-<prerelease>` — everything else is
 * refused. The tag's version must equal `package.json` exactly, so a stable
 * tag can never publish a `-dev.0` package and vice versa. A prerelease
 * version keeps out of `latest`: its npm dist-tag is the first prerelease
 * identifier (`0.5.0-dev.0` → `dev`, `1.0.0-rc.2` → `rc`); stable versions
 * route to `latest`.
 *
 * On success the values are printed, and written to `$GITHUB_OUTPUT` when
 * that variable is set (CI): `version`, `dist_tag`, `prerelease`.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Strict full SemVer with a leading `v`, no build metadata. */
const TAG_PATTERN =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-((0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(\.(0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

export interface ReleaseRefs {
  /** Version as published, e.g. `0.5.0`. */
  version: string;
  /** The tag the version came from, e.g. `v0.5.0`. */
  tag: string;
  /** Prerelease identifiers, e.g. `dev.0`, or `null` for a stable version. */
  prerelease: string | null;
  /** npm dist-tag: `latest` for stables, the first identifier otherwise. */
  distTag: string;
}

/** Parse an accepted release tag, or return `null` for any refused form. */
export function parseReleaseTag(tag: string): ReleaseRefs | null {
  const match = TAG_PATTERN.exec(tag);
  if (!match) return null;
  const version = tag.slice(1);
  const index = version.indexOf("-");
  const prerelease = index === -1 ? null : version.slice(index + 1);
  return {
    version,
    tag,
    prerelease,
    distTag: prerelease === null ? "latest" : prerelease.split(".")[0]!,
  };
}

const pkgDir = join(import.meta.dir, "..");

function main(): number {
  const argv = process.argv.slice(2);
  let tag = process.env.GITHUB_REF_NAME ?? "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tag") tag = argv[++i] ?? "";
    else {
      console.error(`release-refs: unknown argument ${argv[i]}`);
      return 2;
    }
  }
  const refs = parseReleaseTag(tag);
  if (!refs) {
    console.error(
      `release-refs: refusing tag "${tag}": releases publish only strict ` +
        `SemVer tags (vX.Y.Z or vX.Y.Z-<prerelease>, no build metadata); ` +
        `see docs/dev/WORKFLOW.md — tags are cut on main after the release PR merges`,
    );
    return 1;
  }
  const pkg = JSON.parse(
    readFileSync(join(pkgDir, "package.json"), "utf8"),
  ) as { name: string; version: string };
  if (pkg.version !== refs.version) {
    console.error(
      `release-refs: refusing ${refs.tag}: package ${pkg.name} is at ` +
        `${pkg.version}, not the release-ready ${refs.version}. Update the ` +
        `version in ts/package.json before tagging.`,
    );
    return 1;
  }
  const outputs = {
    version: refs.version,
    dist_tag: refs.distTag,
    prerelease: refs.prerelease === null ? "false" : "true",
  };
  const target = process.env.GITHUB_OUTPUT;
  const text = Object.entries(outputs)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  if (target) appendFileSync(target, `${text}\n`);
  else console.log(text);
  return 0;
}

if (import.meta.main) process.exit(main());
