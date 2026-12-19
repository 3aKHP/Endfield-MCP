/**
 * Live wiki smoke test: both online tools through a real binary.
 *
 * Spawns the entry point, then drives `ef_wiki_search` and every action of
 * `ef_wiki_page` (read, sections, links in both directions, categories,
 * template) against endfield.wiki.gg, plus the argument combinations that
 * must fail at validation without any network. Verifies that the configured
 * User-Agent (default: descriptive bot UA) actually clears the wiki.gg WAF.
 *
 * Run (from the package directory):
 *   bun run scripts/smoke-live.ts
 *
 * Not part of `bun test` (it needs the network on every run). `EF_BIN` names
 * the executable under test, default the built `dist/server.js`. No snapshot
 * is needed: the wiki tools answer while the local text tools are
 * unavailable, and the store lives in a temporary directory that is removed
 * afterwards. Auto-install and background updates are switched off.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { accessSync, constants, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { removeScratch } from "../src/reading/fsRetry.js";

const pkgDir = join(import.meta.dir, "..");
const entry = process.env.EF_BIN ?? join(pkgDir, "dist", "server.js");
// The entry point is executed through its shebang, so it must be executable.
accessSync(entry, constants.X_OK);

const cfg = loadConfig();
console.log(`Endpoint: ${cfg.wikiEndpoint}`);
console.log(`UA: ${cfg.wikiUserAgent}`);
console.log(`Referer: ${cfg.wikiReferer}`);
console.log("");

type Data = Record<string, any>;

const client = new Client({ name: "endfield-mcp-smoke-live", version: "1" });
const home = mkdtempSync(join(tmpdir(), "ef-smoke-live-"));
let calls = 0;

/** Call one tool; with `fail` the call must answer with an error result. */
async function call(
  name: string,
  args: Record<string, unknown>,
  fail = false,
): Promise<Data | string> {
  const result = await client.callTool({ name, arguments: args });
  calls++;
  const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
  assert.equal(!!result.isError, fail, `${name}: ${text.slice(0, 200)}`);
  if (fail) return text;
  assert(result.structuredContent, `${name} returned no structured content`);
  return result.structuredContent as Data;
}

try {
  await client.connect(
    new StdioClientTransport({
      command: entry,
      env: {
        EF_STORY_HOME: home,
        // The assertions below read structuredContent, which the server only
        // attaches when this flag is on (same as smoke-stdio.ts).
        EF_STRUCTURED: "1",
        EF_STORY_AUTO_INSTALL: "0",
        EF_STORY_UPDATE_HOURS: "0",
      },
    }),
  );

  // ef_wiki_search: real hits with titles and snippets.
  const search = (await call("ef_wiki_search", {
    query: "Endfield",
    limit: 3,
  })) as Data;
  assert(search.totalHits >= 1, "the wiki search found nothing");
  assert(Array.isArray(search.results) && search.results.length >= 1);
  assert(search.results.every((r: Data) => typeof r.title === "string"));
  console.log(`ef_wiki_search: ${search.totalHits} hits`);
  const page = search.results[0]!.title as string;
  console.log(`ef_wiki_search: first hit "${page}"`);

  // ef_wiki_page: every action on the first hit.
  const sections = (await call("ef_wiki_page", {
    title: page,
    action: "sections",
  })) as Data;
  assert(Array.isArray(sections.page), "sections did not return a list");
  const first = sections.page[0]?.index;
  if (first !== undefined) {
    const read = (await call("ef_wiki_page", {
      title: page,
      action: "read",
      // MediaWiki reports section indexes as strings; the tool takes a number.
      section: Number(first),
    })) as Data;
    assert(typeof read.page === "string" && read.page.length > 0);
  }
  console.log(
    `ef_wiki_page: sections ${sections.page.length}${first !== undefined ? ", read OK" : " (none to read)"}`,
  );

  const outLinks = (await call("ef_wiki_page", {
    title: page,
    action: "links",
  })) as Data;
  assert(Array.isArray(outLinks.page.links), "outbound links missing");
  const inLinks = (await call("ef_wiki_page", {
    title: page,
    action: "links",
    direction: "inbound",
  })) as Data;
  assert(Array.isArray(inLinks.page.links), "inbound links missing");
  console.log(
    `ef_wiki_page: links ${outLinks.page.links.length} outbound / ${inLinks.page.links.length} inbound`,
  );

  const categories = (await call("ef_wiki_page", {
    title: page,
    action: "categories",
  })) as Data;
  assert(Array.isArray(categories.page), "categories did not return a list");
  const template = (await call("ef_wiki_page", {
    title: page,
    action: "template",
  })) as Data;
  assert(template.page && typeof template.page === "object");
  console.log(
    `ef_wiki_page: categories ${categories.page.length}, template ${Object.keys(template.page).length}`,
  );

  // Argument validation answers locally, without the network.
  assert.equal(
    await call(
      "ef_wiki_page",
      { title: page, action: "sections", section: 1 },
      true,
    ),
    "section 仅用于 read；direction 和 limit 仅用于 links。",
  );
  assert.match(
    (await call("ef_wiki_search", { query: "Endfield", limit: 0 }, true)) as string,
    /Validation|必须|greater/,
  );
  console.log("ef_wiki_page/ef_wiki_search: argument validation answers offline");

  console.log(`live OK, ${calls} calls through ${entry}`);
} finally {
  await client.close();
  await removeScratch(home);
}
