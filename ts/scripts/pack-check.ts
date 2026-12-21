/**
 * Packaging check: build from an empty `dist/`, pack exactly one tarball,
 * assert its content list and entry modes, install it into a clean prefix,
 * and exercise the installed binary — never `dist/` directly.
 *
 * Usage (from the package directory):
 *   bun run scripts/pack-check.ts [--out <dir>] [--smoke-db <database>]
 *
 * Steps, in order:
 *   1. rebuild `dist/` from scratch and assert the Bun shebang + exec bit
 *   2. `npm pack` into a fresh temporary directory (exactly one tarball)
 *   3. assert the tarball content list (only what `files` allows plus the
 *      files npm always adds), the `dist/server.js` exec bit and shebang
 *   4. install the tarball into a clean prefix and assert the bin and version
 *   5. import the shared synthetic fixture (`tests/fixtures/reading`) with
 *      `story import`, auto-install off and a temporary `EF_STORY_HOME`
 *   6. stdio handshake with the installed binary against the imported store:
 *      `initialize`, then `tools/list` with exactly the eight tools
 *   7. smoke scripts with `EF_BIN=<prefix>/bin/endfield-mcp`: smoke-fixture
 *      always (all eight tools over the synthetic package, no snapshot and
 *      no network), smoke-http always (no-snapshot path, plus the snapshot
 *      path with `--smoke-db`), smoke-stdio only when `--smoke-db` names a
 *      snapshot database — its assertions target the sample snapshot
 *   8. with `--out`, copy the checked tarball somewhere for archiving (CD)
 *
 * Network: only the npm registry, to resolve the dependencies of the
 * installed tarball. Nothing is published here.
 */

import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { removeScratch } from "../src/reading/fsRetry.js";

const pkgDir = join(import.meta.dir, "..");
const fixtureDir = join(pkgDir, "tests", "fixtures", "reading");

const TOOLS = [
  "ef_artwork",
  "ef_catalog",
  "ef_character",
  "ef_document",
  "ef_search",
  "ef_story",
  "ef_timeline",
  "ef_wiki_page",
  "ef_wiki_search",
];

const fail = (message: string): never => {
  console.error(`pack-check: ${message}`);
  process.exit(1);
};

// --- arguments -------------------------------------------------------------

let out: string | null = null;
let smokeDb: string | null = null;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const flag = argv[i];
  const value = argv[++i];
  if (!value) fail(`${flag} needs a value`);
  if (flag === "--out") out = value;
  else if (flag === "--smoke-db") smokeDb = value;
  else fail(`unknown argument ${flag}`);
}

// --- child helpers ---------------------------------------------------------

type Env = Record<string, string>;

/** The ambient environment without any `EF_*` setting of this machine. */
const cleanEnv = (): Env =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) => !key.startsWith("EF_") && value !== undefined,
    ),
  ) as Env;

async function run(
  cmd: string[],
  opts: { cwd?: string; env?: Env } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function runStrict(
  label: string,
  cmd: string[],
  opts: { cwd?: string; env?: Env } = {},
): Promise<string> {
  const result = await run(cmd, opts);
  if (result.code !== 0)
    fail(`${label} failed (exit ${result.code}):\n${result.stderr.slice(-2000)}`);
  if (result.stdout.trim()) console.log(`[${label}]\n${result.stdout.trim()}`);
  return result.stdout;
}

// --- 1. build from an empty dist/ ------------------------------------------

await removeScratch(join(pkgDir, "dist"));
await runStrict("build", ["bun", "run", "scripts/build.ts"], { cwd: pkgDir });

const builtEntry = join(pkgDir, "dist", "server.js");
const builtMode = statSync(builtEntry).mode & 0o777;
assert(
  (builtMode & 0o111) === 0o111,
  `dist/server.js lost its executable bit: ${builtMode.toString(8)}`,
);
assert.equal(
  readFileSync(builtEntry, "utf8").split("\n", 1)[0],
  "#!/usr/bin/env bun",
  "dist/server.js lost its Bun shebang",
);
console.log("built dist/ from scratch; dist/server.js is executable");

// --- 2. npm pack into a fresh directory ------------------------------------

const workDir = mkdtempSync(join(tmpdir(), "ef-pack-"));
let installedVersion: string | null = null;
try {
  const prefixDir = join(workDir, "prefix");
  const homeDir = join(workDir, "home");
  mkdirSync(prefixDir);
  mkdirSync(homeDir);
  await runStrict(
    "npm pack",
    ["npm", "pack", "--pack-destination", workDir],
    { cwd: pkgDir },
  );
  const tarballs = readdirSync(workDir).filter((name) =>
    name.endsWith(".tgz"),
  );
  assert.equal(
    tarballs.length,
    1,
    `npm pack produced ${tarballs.length} tarballs`,
  );
  const tarball = join(workDir, tarballs[0]!);
  const bytes = statSync(tarball).size;
  const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");

  // --- 3. content list, exec bit and shebang inside the tarball ------------

  const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
    name: string;
    version: string;
    files: string[];
  };

  /** Entries npm always adds on top of the `files` allowlist. */
  const expected = new Set<string>(["package.json"]);
  for (const name of readdirSync(pkgDir))
    if (/^readme/i.test(name) || /^licen[cs]e/i.test(name)) expected.add(name);
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(join(pkgDir, dir))) {
      const relative = prefix ? `${prefix}/${name}` : name;
      if (statSync(join(pkgDir, dir, name)).isDirectory())
        walk(join(dir, name), relative);
      else expected.add(relative);
    }
  };
  for (const pattern of pkg.files) {
    if (pattern === "dist/") walk("dist", "dist");
    else if (statSync(join(pkgDir, pattern)).isFile())
      expected.add(pattern.replace(/^\.\//, ""));
    else fail(`unsupported files pattern ${pattern} in package.json`);
  }

  const listing = await runStrict("tar list", ["tar", "-tvzf", tarball]);
  const entries = new Map<string, string>();
  for (const line of listing.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    const mode = parts[0] ?? "";
    const name = parts.slice(5).join(" ").replace(/^package\//, "");
    if (!/^[dl-][rwxstST-]{9}$/.test(mode) || !name)
      fail(`unreadable tar line: ${line}`);
    if (name !== "" && !name.endsWith("/")) entries.set(name, mode);
  }
  const missing = [...expected].filter((name) => !entries.has(name));
  const unexpected = [...entries.keys()].filter((name) => !expected.has(name));
  assert.deepEqual(
    { missing, unexpected },
    { missing: [], unexpected: [] },
    "tarball content list does not match the files allowlist",
  );
  assert.equal(entries.get("dist/server.js"), "-rwxr-xr-x");
  const extractDir = join(workDir, "extract");
  mkdirSync(extractDir);
  await runStrict("tar extract", [
    "tar",
    "-xzf",
    tarball,
    "-C",
    extractDir,
    "package/dist/server.js",
  ]);
  assert.equal(
    readFileSync(
      join(extractDir, "package", "dist", "server.js"),
      "utf8",
    ).split("\n", 1)[0],
    "#!/usr/bin/env bun",
    "the packed dist/server.js lost its Bun shebang",
  );
  console.log(
    `tarball ${tarballs[0]}: ${bytes} bytes, sha256 ${sha256}, ${entries.size} entries, content list OK`,
  );

  // --- 4. install into a clean prefix --------------------------------------

  await runStrict(
    "npm install",
    ["npm", "install", "-g", "--prefix", prefixDir, tarball],
    { cwd: workDir },
  );
  const bin = join(prefixDir, "bin", "endfield-mcp");
  assert(existsSync(bin), `no bin link at ${bin}`);
  installedVersion = (
    JSON.parse(
      readFileSync(
        join(prefixDir, "lib", "node_modules", pkg.name, "package.json"),
        "utf8",
      ),
    ) as { version: string }
  ).version;
  assert.equal(installedVersion, pkg.version, "installed version mismatch");
  console.log(`installed endfield-mcp ${installedVersion} (${bin})`);

  // --- 5. import the synthetic fixture through the installed binary --------

  const childEnv: Env = {
    ...cleanEnv(),
    EF_STORY_AUTO_INSTALL: "0",
    EF_STORY_HOME: homeDir,
  };
  const imported = await run([bin, "story", "import", fixtureDir], {
    env: childEnv,
  });
  if (imported.code !== 0)
    fail(`story import failed (exit ${imported.code}):\n${imported.stderr}`);
  const report = JSON.parse(imported.stdout) as {
    snapshot?: string;
    changed?: boolean;
  };
  assert(/^[a-f0-9]{64}$/.test(report.snapshot ?? ""), "import: no snapshot id");
  assert.equal(report.changed, true, "import: generation not set as current");
  const generations = readdirSync(join(homeDir, "generations"));
  assert.equal(generations.length, 1, "import: unexpected generation count");
  const importedDb = join(homeDir, "generations", generations[0]!, "endfield.sqlite");
  assert(statSync(importedDb).size > 0, "import: installed database is empty");
  console.log(`story import: snapshot ${report.snapshot} is current`);

  // --- 6. stdio handshake against the imported store -----------------------

  const server = Bun.spawn([bin], {
    env: { ...childEnv, EF_STRUCTURED: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const decoder = new TextDecoder();
  let buffer = "";
  const stdout = server.stdout.getReader()!;
  const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> =>
    Promise.race([
      work,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(Error(`timeout after ${ms}ms`)), ms),
      ),
    ]);
  async function nextMessage(): Promise<Record<string, any>> {
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) return JSON.parse(line) as Record<string, any>;
        continue;
      }
      const { value, done } = await stdout.read();
      if (done) throw Error(`server closed stdout; stderr: ${buffer.slice(-500)}`);
      buffer += decoder.decode(value);
    }
  }
  let nextId = 0;
  async function request(method: string, params: Record<string, unknown>) {
    const id = ++nextId;
    server.stdin!.write(
      JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
    );
    await server.stdin!.flush();
    const message = await withTimeout(nextMessage(), 60_000);
    if (message.error)
      throw Error(`${method}: ${JSON.stringify(message.error).slice(0, 300)}`);
    return message.result;
  }
  try {
    const initialized = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "endfield-mcp-pack-check", version: "0" },
    });
    assert(initialized.protocolVersion, "initialize: no protocol version");
    server.stdin!.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
    await server.stdin!.flush();
    const list = await request("tools/list", {});
    assert.deepEqual(
      (list.tools as Array<{ name: string }>).map((tool) => tool.name).sort(),
      TOOLS,
      "tools/list is not exactly the nine tools",
    );
    const catalog = await request("tools/call", {
      name: "ef_catalog",
      arguments: { scope: "mission" },
    });
    assert(!catalog.isError, "ef_catalog failed on the imported snapshot");
    const rows = (catalog.structuredContent as { rows?: unknown[] }).rows;
    assert(
      Array.isArray(rows) && rows.length > 0,
      "ef_catalog returned no rows",
    );
    console.log(
      `stdio handshake OK: ${TOOLS.length} tools, catalog of the imported snapshot works`,
    );
  } finally {
    server.kill();
    await server.exited;
  }

  // --- 7. smoke scripts through the installed binary -----------------------

  const smokeEnv: Env = { ...cleanEnv(), EF_BIN: bin };
  await runStrict(
    "smoke-fixture",
    ["bun", "run", "scripts/smoke-fixture.ts"],
    { cwd: pkgDir, env: smokeEnv },
  );
  if (smokeDb) smokeEnv.EF_STORY_DB = smokeDb;
  await runStrict(
    "smoke-http",
    ["bun", "run", "scripts/smoke-http.ts"],
    { cwd: pkgDir, env: smokeEnv },
  );
  if (smokeDb) {
    await runStrict(
      "smoke-stdio",
      ["bun", "run", "scripts/smoke-stdio.ts"],
      { cwd: pkgDir, env: smokeEnv },
    );
  } else {
    console.log(
      "smoke-stdio skipped: its assertions need a real snapshot; pass --smoke-db <database> to run it",
    );
  }

  // --- 8. hand the checked tarball to the caller ---------------------------

  if (out) {
    mkdirSync(out, { recursive: true });
    const target = join(out, tarballs[0]!);
    copyFileSync(tarball, target);
    console.log(`checked tarball copied to ${target}`);
  }
  console.log(`tarball ${tarballs[0]} ${bytes} bytes sha256 ${sha256}`);
  console.log(`installed endfield-mcp ${installedVersion}`);
} finally {
  await removeScratch(workDir);
}
