/**
 * Continuations: the tool and arguments that open what a search hit, a
 * timeline row or a catalog entry refers to. Search, catalog and timeline all
 * return these, so a reader never has to know resource naming conventions to
 * take the next step.
 */

import type { ReaderContext } from "./context.js";

export interface OpenTarget {
  tool: string;
  arguments: Record<string, unknown>;
}

/** Prefix of table-record scenes that the lore and encyclopedia readers own. */
const TABLE_READERS: Array<[string, string]> = [
  ["table/PrtsAllItem/", "lore"],
  ["table/WikiEntryDataTable/", "wiki"],
];

/**
 * How to open the material a source reference points at. `undefined` when
 * the reference has no known material.
 */
export function openReference(
  o: { kind: string; scene: string; src: string; k: string },
  lang: string,
): OpenTarget | undefined {
  if (o.kind === "text") {
    return o.scene
      ? {
          tool: "ef_document",
          arguments: { kind: "scene", target: o.scene, lang },
        }
      : { tool: "ef_document", arguments: { kind: "text", target: o.k, lang } };
  }
  if (!o.scene) return undefined;
  if (o.kind === "voice" || o.kind === "archive") {
    return {
      tool: "ef_character",
      arguments: {
        name: o.scene.split("/")[1],
        section: o.kind === "voice" ? "voices" : "archives",
        lang,
        offset: Number(o.src.split("/")[3]) || 0,
      },
    };
  }
  if (o.kind === "mission")
    return {
      tool: "ef_story",
      arguments: { kind: "mission", target: o.scene },
    };
  if (o.kind === "sns" || o.kind === "sns-option") {
    return { tool: "ef_story", arguments: { kind: "chat", target: o.scene } };
  }
  for (const [prefix, kind] of TABLE_READERS) {
    if (o.scene.startsWith(prefix)) {
      return {
        tool: "ef_document",
        arguments: { kind, target: o.scene.slice(prefix.length) },
      };
    }
  }
  return {
    tool: "ef_document",
    arguments: { kind: "scene", target: o.scene, lang },
  };
}

/** How a scene is opened on its own: a dialogue tree plays, a thread reads, a record lists. */
export function openScene(
  ctx: ReaderContext,
  id: string,
  lang = "CN",
): OpenTarget {
  if (ctx.isGraph(id)) return storyCall("scene", id, { lang });
  if (id.startsWith("sns_")) return storyCall("chat", id);
  if (ctx.hasMission(id)) return storyCall("mission", id);
  return {
    tool: "ef_document",
    arguments: { kind: "scene", target: id, lang },
  };
}

/** Arguments to continue a story reading from its first page. */
export function storyCall(
  kind: string,
  target: string,
  extra: Record<string, unknown> = {},
): OpenTarget {
  return { tool: "ef_story", arguments: { kind, target, ...extra } };
}
