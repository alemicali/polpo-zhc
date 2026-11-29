/**
 * Cursor pagination shared by the list endpoints.
 *
 * Cursors are opaque to clients: base64url of a small JSON array (the sort key of the last row
 * returned, then its id). Ordering always ends with the id, so rows that share a timestamp keep
 * a stable order and a page boundary between them never skips or repeats one.
 *
 * A list endpoint enters "paged mode" only when the client sends one of its paging params
 * (`limit`, `cursor`…); without them it answers exactly as before (backward compatible).
 */

import { z } from "@hono/zod-openapi";

export type CursorKey = string | number;

/** Encode a sort key (e.g. `[updatedAt, id]`) as an opaque cursor. */
export function encodeCursor(key: ReadonlyArray<CursorKey>): string {
  return Buffer.from(JSON.stringify(key), "utf8").toString("base64url");
}

/** Decode an opaque cursor; `null` when it is not one of ours. */
export function decodeCursor(raw: string | null | undefined): CursorKey[] | null {
  if (!raw) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(value) || value.length === 0) return null;
    if (!value.every((v) => typeof v === "string" || typeof v === "number")) return null;
    return value as CursorKey[];
  } catch {
    return null;
  }
}

/** Thrown for a cursor the endpoint cannot read; routes answer 400 INVALID_CURSOR. */
export class InvalidCursorError extends Error {
  readonly code = "INVALID_CURSOR";
  constructor(cursor: string) {
    super(`cursor "${cursor.length > 60 ? `${cursor.slice(0, 60)}…` : cursor}" is not a cursor this list returned (pass the previous page's nextCursor, or omit it for the first page)`);
    this.name = "InvalidCursorError";
  }
}

/** `limit` query param → 1..max, `fallback` when absent or not a number. */
export function parseLimit(raw: string | undefined | null, fallback = 50, max = 200): number {
  const n = raw === undefined || raw === null || raw === "" ? NaN : parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(max, n));
}

function compareKey(a: CursorKey, b: CursorKey): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  const sa = String(a), sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** Compare two sort keys element by element. */
export function compareKeys(a: ReadonlyArray<CursorKey>, b: ReadonlyArray<CursorKey>): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = compareKey(a[i] ?? "", b[i] ?? "");
    if (d !== 0) return d;
  }
  return 0;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface PageOptions<T> {
  limit: number;
  cursor?: string | null;
  /** Sort key of a row; the last element should be its unique id (tiebreak). */
  key: (item: T) => CursorKey[];
  /** `desc` (default): newest/greatest first. */
  order?: "asc" | "desc";
}

/**
 * Page an in-memory list: sort by `key` (stable, id tiebreak), keep the rows strictly after the
 * cursor, take `limit`. Throws {@link InvalidCursorError} for an unreadable cursor.
 */
export function paginate<T>(all: ReadonlyArray<T>, opts: PageOptions<T>): Page<T> {
  const dir = opts.order === "asc" ? 1 : -1;
  const keyed = all.map((item) => ({ item, key: opts.key(item) }));
  keyed.sort((a, b) => dir * compareKeys(a.key, b.key));
  let start = 0;
  if (opts.cursor) {
    const after = decodeCursor(opts.cursor);
    if (!after) throw new InvalidCursorError(opts.cursor);
    start = keyed.findIndex((row) => dir * compareKeys(row.key, after) > 0);
    if (start < 0) start = keyed.length;
  }
  const slice = keyed.slice(start, start + opts.limit);
  const hasMore = start + opts.limit < keyed.length;
  const last = slice[slice.length - 1];
  return {
    items: slice.map((row) => row.item),
    nextCursor: hasMore && last ? encodeCursor(last.key) : null,
    hasMore,
  };
}

/** The `{ ok: false, code: "INVALID_CURSOR" }` body for a bad cursor. */
export function invalidCursorBody(err: InvalidCursorError) {
  return { ok: false as const, error: err.message, code: err.code };
}

/** OpenAPI query params shared by the paged lists. */
export const pageQuery = {
  limit: z.string().optional().openapi({ description: "Page size (1–200). Sending `limit` or `cursor` switches the response to a page: `{ <items>, nextCursor, hasMore }`. Without either, the full list is returned as before." }),
  cursor: z.string().optional().openapi({ description: "Opaque cursor: the previous page's `nextCursor`. Omit (or send empty) for the first page." }),
};

/** Paging params present? (`cursor=` empty counts: an explicit first page.) */
export function wantsPage(q: { limit?: string; cursor?: string }): boolean {
  return q.limit !== undefined || q.cursor !== undefined;
}

/** Timestamp-ish field of a row for sorting (`updatedAt` → `createdAt` → ""). */
export function timeOf(row: unknown, ...fields: string[]): string {
  const r = row as Record<string, unknown>;
  for (const f of fields.length ? fields : ["updatedAt", "createdAt"]) {
    const v = r?.[f];
    if (typeof v === "string" && v) return v;
    if (typeof v === "number") return new Date(v).toISOString();
  }
  return "";
}

/** Id-ish field of a row (`id` → `name`). */
export function idOf(row: unknown): string {
  const r = row as Record<string, unknown>;
  return String(r?.id ?? r?.name ?? "");
}
