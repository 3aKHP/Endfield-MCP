/**
 * Build the package: emit with tsc, then mark the entry point executable.
 *
 * tsc writes every output file with the default file mode, and npm 11 keeps
 * the mode a tarball carries instead of fixing up bin targets. The entry
 * point keeps its Bun shebang, so it has to leave the build executable.
 */

import { chmodSync } from "node:fs";
import { join } from "node:path";

const tsc = Bun.spawn(["bun", "x", "tsc"], {
  cwd: join(import.meta.dir, ".."),
  stdout: "inherit",
  stderr: "inherit",
});
if ((await tsc.exited) !== 0) process.exit(1);

const entry = join(import.meta.dir, "..", "dist", "server.js");
chmodSync(entry, 0o755);
console.log(`built dist/ (${entry} is executable)`);
