/**
 * Test-only {@link JsonStore} over a directory of JSON files.
 *
 * Production reads everything from a text snapshot. The projection tests
 * (characters, worldview) predate snapshots and lay their fixtures out as
 * files, so they use this store: one file per resource, and localized text
 * in `i18n/<lang>.json` as a flat `{ id: text }` map.
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { JsonStore } from "../../src/data/stores.js";

function normalize(path: string): string {
  const cleaned = path.replace(/\\/g, "/").replace(/^\/+/, "");
  const inside = !isAbsolute(cleaned) && !cleaned.split("/").includes("..");
  if (!inside) throw new Error(`Path escapes the store root: ${path}`);
  return cleaned;
}

/**
 * Quote every integer literal beyond the safe range, outside strings, so
 * `JSON.parse` keeps localization ids exact. Kept for fixtures that are
 * written as raw text with bare int64 ids.
 */
function parseInt64Safe(text: string): string {
  // We build the output character-by-character. This is O(n) and allocates
  // one string; the alternative (regex with string-skip) can't be made
  // correct without variable-width lookbehind, which JS doesn't support.
  let out = "";
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i]!;

    // String literal: copy verbatim until the closing unescaped quote.
    if (ch === '"') {
      out += ch;
      i++;
      while (i < len) {
        const s = text[i]!;
        out += s;
        i++;
        if (s === "\\") {
          // Escaped char — copy the next char too, whatever it is.
          if (i < len) {
            out += text[i]!;
            i++;
          }
        } else if (s === '"') {
          break;
        }
      }
      continue;
    }

    // Potential number: starts with digit or sign+digit, in a value
    // position (we're not inside a string, and the preceding non-ws char
    // is one of `:`, `,`, `[`, `{`, or start-of-text).
    if (ch === "-" || ch === "+" || (ch >= "0" && ch <= "9")) {
      // Confirm this is a value position, not e.g. a bare `-` in text.
      // Walk back past whitespace to find the structural char.
      let j = i - 1;
      while (
        j >= 0 &&
        (text[j] === " " ||
          text[j] === "\t" ||
          text[j] === "\n" ||
          text[j] === "\r")
      ) {
        j--;
      }
      const structural = j < 0 ? "{" : text[j]!; // start-of-text acts like object start
      if (
        structural === ":" ||
        structural === "," ||
        structural === "[" ||
        structural === "{"
      ) {
        // Capture the full numeric token: sign + digits.
        let numStart = i;
        if (text[i] === "-" || text[i] === "+") i++;
        const digitStart = i;
        while (i < len && text[i] >= "0" && text[i] <= "9") i++;
        const digitCount = i - digitStart;

        // Skip floats entirely: a `.` or exponent means this isn't an int.
        if (
          i < len &&
          (text[i] === "." || text[i] === "e" || text[i] === "E")
        ) {
          out += text.substring(numStart, i);
          continue; // let the main loop handle the fractional part
        }

        if (digitCount >= 15) {
          const digits = text.substring(numStart, i);
          const n = BigInt(digits);
          if (
            n > BigInt(Number.MAX_SAFE_INTEGER) ||
            n < BigInt(-Number.MAX_SAFE_INTEGER)
          ) {
            out += `"${digits}"`;
            continue;
          }
        }
        out += text.substring(numStart, i);
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

export class DirectoryStore implements JsonStore {
  private readonly languages = new Map<string, Record<string, string>>();

  constructor(private readonly root: string) {}

  private file(path: string): string {
    const target = resolve(this.root, normalize(path));
    const rel = relative(this.root, target);
    if (rel.startsWith("..") || isAbsolute(rel))
      throw new Error(`Path escapes the store root: ${path}`);
    return target;
  }

  exists(path: string): boolean {
    return existsSync(this.file(path));
  }

  readText(path: string): string {
    return readFileSync(this.file(path), "utf-8");
  }

  readJson<T = unknown>(path: string): T {
    return JSON.parse(this.readText(path)) as T;
  }

  readJsonInt64Safe<T = unknown>(path: string): T {
    return JSON.parse(parseInt64Safe(this.readText(path))) as T;
  }

  lookupText(lang: string, key: string): string | undefined {
    let table = this.languages.get(lang);
    if (!table) {
      table = this.exists(`i18n/${lang}.json`)
        ? this.readJson<Record<string, string>>(`i18n/${lang}.json`)
        : {};
      this.languages.set(lang, table);
    }
    return table[key];
  }

  describe(): string {
    return `directory ${this.root}`;
  }

  close(): void {
    this.languages.clear();
  }
}
