/**
 * Tiny ETag helper for list endpoints.
 *
 * Why: cold-load over Tailscale spends 100-300ms per request on TLS +
 * RTT baseline. Returning 304 Not Modified on unchanged lists turns the
 * heaviest payloads (tasks, missions, sessions, agents) into a sub-KB
 * conditional response. Bandwidth saving is significant on /tasks where
 * even the slim projection can be 50-80KB across hundreds of rows.
 *
 * Hash strategy: md5 over a stable short fingerprint. We let callers
 * compute the fingerprint themselves (count + max(updatedAt) is cheap
 * and avoids re-serializing the body twice); for arrays of objects with
 * `updatedAt`/`createdAt`, `quickFingerprint()` does this in one pass.
 *
 * Not for: streaming endpoints (SSE has no notion of If-None-Match for
 * the open stream itself), mutation endpoints, or detail endpoints that
 * are already cheap on a single record.
 */

import { createHash } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";

/** Compute a quick fingerprint for an array of records keyed by id + timestamp.
 *  Accepts loosely-typed records — typed entities (`Task`, `Mission`,
 *  `AgentConfig`) don't carry an index signature so we widen at the
 *  boundary rather than spreading `Record<string, unknown>` through the
 *  domain types. */
export function quickFingerprint(items: ReadonlyArray<unknown>): string {
  // Iterate once: capture count and the most recent updatedAt/createdAt.
  // Add a few stable per-row touches (id + status when present) so a row
  // status-flipping bumps the hash even if updatedAt didn't change.
  let maxTs = "";
  const parts: string[] = [String(items.length)];
  for (const item of items) {
    const it = item as Record<string, unknown>;
    const ts = (it.updatedAt as string | undefined) ?? (it.createdAt as string | undefined) ?? "";
    if (ts > maxTs) maxTs = ts;
    // status flip without updatedAt change is rare but possible — fold a
    // tiny per-row digest in so the hash still moves.
    const id = (it.id as string | undefined) ?? (it.name as string | undefined) ?? "";
    const status = (it.status as string | undefined) ?? "";
    if (id || status) parts.push(`${id}:${status}`);
  }
  parts.push(maxTs);
  return createHash("md5").update(parts.join("|")).digest("hex").slice(0, 16);
}

/** Fingerprint of the full content. For small lists whose rows change without
 *  a timestamp (agent configs have no `updatedAt`), where quickFingerprint
 *  would keep the same ETag after an edit and clients would get a stale 304. */
export function contentFingerprint(value: unknown): string {
  return createHash("md5").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

/** Build an ETag string in the standard quoted-hex form. */
export function buildETag(hash: string): string {
  return `"${hash}"`;
}

/** Weak ETag (`W/"…"`) of a content hash: equal JSON, equal tag. */
export function buildWeakETag(hash: string): string {
  return `W/"${hash}"`;
}

/** The opaque part of an entity tag: `W/"abc"` and `"abc"` are both `abc`. */
function opaqueTag(tag: string): string {
  const t = tag.trim();
  return (t.startsWith("W/") ? t.slice(2) : t).replace(/^"|"$/g, "");
}

/**
 * Does an `If-None-Match` header match `etag`? Weak comparison (RFC 9110 §13.1.2): `W/"x"` matches
 * `"x"`, a comma-separated list matches when any member does, `*` matches anything.
 */
export function ifNoneMatchMatches(header: string | null | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const want = opaqueTag(etag);
  return header.split(",").some((part) => part.trim() !== "" && opaqueTag(part) === want);
}

/**
 * Conditional GET helper.
 *
 * Returns `true` if the request's `If-None-Match` already names this entity — the caller
 * should `return c.body(null, 304)` immediately. Either way the ETag header is set on the
 * outgoing response.
 *
 * Usage:
 *   const etag = buildETag(contentFingerprint(body));
 *   if (handleConditional(c, etag)) return c.body(null, 304);
 *   return c.json(body);
 */
export function handleConditional(c: Context, etag: string): boolean {
  c.header("ETag", etag);
  c.header("Cache-Control", "private, must-revalidate");
  return ifNoneMatchMatches(c.req.header("if-none-match"), etag);
}

/** Responses larger than this are not hashed by {@link conditionalGet} (the hash would cost more than it saves). */
const MAX_HASHED_BODY = 8 * 1024 * 1024;

/**
 * Middleware: weak ETag on every successful JSON GET, and `304 Not Modified` when the request's
 * `If-None-Match` names it. The tag is an md5 of the serialized body, so it moves whenever the
 * payload does (a list row edited without a new `updatedAt` included). Routes that already set
 * an ETag (a cheaper version stamp) are left alone; streams, non-JSON bodies, errors and bodies
 * over 8 MB pass through.
 *
 *   app.use("/tasks/*", conditionalGet());
 *
 * `match` limits it to some paths (tested against `c.req.path`).
 */
export function conditionalGet(opts: { match?: (path: string) => boolean } = {}): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return;
    if (opts.match && !opts.match(c.req.path)) return;
    const res = c.res;
    if (res.status !== 200 || res.headers.has("etag")) return;
    if (!(res.headers.get("content-type") ?? "").includes("application/json")) return;
    const length = Number(res.headers.get("content-length") ?? "0");
    if (length > MAX_HASHED_BODY) return;
    // read the body once, as bytes (no clone, no UTF-8 decode and re-encode), and send those bytes
    const body = Buffer.from(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    if (body.length > MAX_HASHED_BODY) {
      c.res = undefined;
      c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
      return;
    }
    const etag = buildWeakETag(createHash("md5").update(body).digest("hex").slice(0, 20));
    headers.set("ETag", etag);
    if (!headers.has("cache-control")) headers.set("Cache-Control", "private, must-revalidate");
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) {
      headers.delete("content-length");
      headers.delete("content-type");
      c.res = undefined; // replace, not merge: Hono copies the old response's headers onto the new one
      c.res = new Response(null, { status: 304, headers });
      return;
    }
    c.res = undefined;
    c.res = new Response(body, { status: res.status, statusText: res.statusText, headers });
  };
}
