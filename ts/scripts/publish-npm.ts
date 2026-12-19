/**
 * Publish the exact tarball the pipeline built and checked — and stay safe
 * when a run is retried after a partial failure.
 *
 * Usage (from the package directory; `--tarball` may point anywhere):
 *   bun run scripts/publish-npm.ts --tarball <endfield-mcp-<v>.tgz> \
 *       --version <0.5.0> --tag <latest|dev|rc…> [--dry-run]
 *
 * Before publishing, the version is looked up on the registry:
 *   - absent            → `npm publish <file> --access public --provenance --tag <tag>`
 *   - present, same
 *     dist.integrity    → already published byte-identically; skip
 *   - present, other
 *     integrity         → hard failure; publishing would shadow a different
 *                         artifact under the same version
 * A lookup that fails for any reason other than "not found" also aborts, so
 * an unreachable registry never turns into a blind republish.
 *
 * Publishing a packed tarball does not run lifecycle scripts from the
 * checkout, so the directory-level `prepublishOnly` guard does not fire
 * here. `--dry-run` only downgrades the publish step itself: `npm publish
 * --dry-run` signs no provenance (the OIDC token only exists in Actions)
 * and publishes nothing, but the `npm view` integrity lookup above still
 * runs against the registry and can still abort the run.
 *
 * The OIDC Trusted Publishing flow needs npm >= 11.5.1 (Node 24) on the
 * PATH, plus `id-token: write` and the `npm` environment in cd.yml — keep
 * that wiring in sync with the npm-side Trusted Publisher configuration.
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const fail = (message: string): never => {
  console.error(`publish-npm: ${message}`);
  process.exit(1);
};

let tarball: string | null = null;
let version: string | null = null;
let distTag: string | null = null;
let dryRun = false;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const flag = argv[i];
  if (flag === "--dry-run") {
    dryRun = true;
    continue;
  }
  const value = argv[++i];
  if (!value) fail(`${flag} needs a value`);
  if (flag === "--tarball") tarball = value;
  else if (flag === "--version") version = value;
  else if (flag === "--tag") distTag = value;
  else fail(`unknown argument ${flag}`);
}
if (!tarball || !version || !distTag)
  fail("--tarball, --version and --tag are all required");

if (!statSync(tarball).isFile()) fail(`no such tarball: ${tarball}`);

/** The `dist.integrity` value the registry would store for this file. */
const integrity = (): string =>
  "sha512-" +
  createHash("sha512").update(readFileSync(tarball!)).digest("base64");

const pkgDir = join(import.meta.dir, "..");
const { name } = JSON.parse(
  readFileSync(join(pkgDir, "package.json"), "utf8"),
) as { name: string };

const lookup = Bun.spawn(
  ["npm", "view", `${name}@${version}`, "dist.integrity", "--json"],
  { stdout: "pipe", stderr: "pipe" },
);
const [stdout, stderr, code] = await Promise.all([
  new Response(lookup.stdout).text(),
  new Response(lookup.stderr).text(),
  lookup.exited,
]);

if (code === 0) {
  const remote = JSON.parse(stdout.trim()) as string;
  if (remote === integrity()) {
    console.log(
      `${name}@${version} is already on npm with an identical integrity; skipping publish`,
    );
    process.exit(0);
  }
  fail(
    `refusing to publish ${name}@${version}: the registry already has this ` +
      `version with a different integrity (${remote}); the local tarball is ` +
      `${integrity()}. Same version, different bytes — investigate before republishing.`,
  );
}
if (!/E404|Not found/i.test(stderr))
  fail(
    `registry lookup for ${name}@${version} failed unexpectedly ` +
      `(exit ${code}); not publishing on an unclear registry state:\n${stderr.slice(-1000)}`,
  );

const publish = ["npm", "publish", tarball, "--access", "public"];
if (dryRun) publish.push("--dry-run");
else publish.push("--provenance");
publish.push("--tag", distTag);
console.log(`publishing: ${publish.join(" ")}`);
const proc = Bun.spawn(publish, { stdout: "inherit", stderr: "inherit" });
if ((await proc.exited) !== 0) fail("npm publish failed");
console.log(
  `${dryRun ? "dry run complete for" : "published"} ${name}@${version} under dist-tag ${distTag}`,
);
