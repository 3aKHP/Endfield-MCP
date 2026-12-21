/**
 * The complete tool surface: six tools over the local text snapshot and two
 * over the online wiki. Registering them performs no I/O, so the stateless
 * HTTP transport can build a fresh server for every request.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ArtworkAccess } from "../artwork/access.js";
import type { ReadingAccess } from "../reading/access.js";
import { registerArtworkTools } from "./artworkTools.js";
import { registerStoryTools } from "./storyTools.js";
import { registerTextTools } from "./textTools.js";
import { registerWikiTools } from "./wikiTools.js";

/** The nine tool names this server registers. */
export const TOOL_NAMES = [
  "ef_search",
  "ef_catalog",
  "ef_story",
  "ef_timeline",
  "ef_character",
  "ef_document",
  "ef_artwork",
  "ef_wiki_search",
  "ef_wiki_page",
] as const;

export function registerTools(
  server: McpServer,
  access: ReadingAccess,
  artwork?: ArtworkAccess | null,
): void {
  registerTextTools(server, access, artwork);
  registerStoryTools(server, access, artwork);
  registerArtworkTools(server, artwork);
  registerWikiTools(server);
}
