/**
 * Paging shared by the list-shaped queries. Lists are paged by offset: a
 * response says whether more rows follow and, when they do, carries the call
 * that fetches them.
 */

import type { OpenTarget } from "../openers.js";

/** Rows a page of source records or references may hold. */
export const RECORDS_PER_PAGE = 40;
/** Rows a page of a catalog may hold. */
export const CATALOG_PER_PAGE = 20;

export interface Page<T> {
  snapshot: string | null;
  offset: number;
  total: number;
  rows: T[];
  next: number | null;
  /** The call that fetches the next page; present when more rows follow. */
  continue?: OpenTarget;
}

export function checkOffset(offset: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error("分页参数无效");
}

/** Slice one page and describe where it ends. */
export function slice<T>(
  rows: T[],
  offset: number,
  limit: number,
): Pick<Page<T>, "offset" | "total" | "rows" | "next"> {
  checkOffset(offset);
  const page = rows.slice(offset, offset + limit);
  return {
    offset,
    total: rows.length,
    rows: page,
    next: offset + page.length < rows.length ? offset + page.length : null,
  };
}

/** The call that continues a list, repeating every argument but with the new offset. */
export function continuation(
  tool: string,
  args: Record<string, unknown>,
  next: number | null,
): OpenTarget | undefined {
  return next === null
    ? undefined
    : { tool, arguments: { ...args, offset: next } };
}
