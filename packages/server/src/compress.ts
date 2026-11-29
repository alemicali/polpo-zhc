/**
 * Response compression for JSON reads.
 *
 * Why: the dashboard's lists are large and repetitive JSON (GET /missions ≈ 1.1 MB, a 50-task
 * page ≈ 140 KB, GET /state ≈ 3.4 MB on a busy instance) and went out uncompressed. Over Tailscale
 * HTTPS or a phone connection that transfer dominates the page's load time; brotli/gzip shrink it
 * ~8-15x.
 *
 * Only finished `application/json` bodies are compressed: never Server-Sent Events, NDJSON or any
 * other stream (a compressor buffers, which would hold live events back), never a body that
 * already has a Content-Encoding, only 200s (never a 206 range or a 304) and never HEAD. Compression runs on the libuv thread
 * pool (async zlib), so a large body does not block the event loop. A strong ETag becomes weak on
 * the compressed variant (RFC 9110 §8.8.3: the bytes differ); If-None-Match compares weakly, so
 * revalidation keeps working.
 *
 * Register it before `conditionalGet()` so it wraps it (it then compresses the 200s and lets the
 * 304s through untouched).
 */

import { promisify } from "node:util";
import { brotliCompress, gzip, constants } from "node:zlib";
import type { MiddlewareHandler } from "hono";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Bodies smaller than this go out as they are (the headers would cost more than the saving). */
const DEFAULT_THRESHOLD = 1024;

export interface CompressJsonOptions {
  /** Minimum body size in bytes (default 1024). */
  threshold?: number;
  /** Paths (tested against `c.req.path`) never compressed, e.g. a relay that forwards upstream bodies. */
  skip?: (path: string) => boolean;
}

/** The encoding the client accepts that we prefer: brotli, then gzip; none otherwise. */
export function pickEncoding(acceptEncoding: string | null | undefined): "br" | "gzip" | null {
  if (!acceptEncoding) return null;
  const accepted = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    accepted.set(name, q ? Number(q.slice(2)) || 0 : 1);
  }
  const ok = (name: string) => (accepted.get(name) ?? accepted.get("*") ?? 0) > 0;
  if (ok("br")) return "br";
  if (ok("gzip")) return "gzip";
  return null;
}

export function compressJson(opts: CompressJsonOptions = {}): MiddlewareHandler {
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  return async (c, next) => {
    await next();
    if (c.req.method === "HEAD") return;
    if (opts.skip?.(c.req.path)) return;
    const res = c.res;
    // 200 only: never a 206 range, a 204/304 without a body, or an error page
    if (!res.body || res.status !== 200) return;
    const headers = res.headers;
    if (headers.has("content-encoding")) return;
    if (!(headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return;
    if (/(?:^|,)\s*no-transform\s*(?:,|$)/i.test(headers.get("cache-control") ?? "")) return;
    const declared = Number(headers.get("content-length") ?? "NaN");
    if (Number.isFinite(declared) && declared < threshold) return;
    const encoding = pickEncoding(c.req.header("accept-encoding"));
    if (!encoding) return;

    const raw = Buffer.from(await res.arrayBuffer());
    const out = new Headers(headers);
    out.append("Vary", "Accept-Encoding");
    if (raw.length < threshold) {
      c.res = undefined; // replace, not merge: Hono copies the old response's headers onto the new one
      c.res = new Response(raw, { status: res.status, statusText: res.statusText, headers: out });
      return;
    }
    const body = encoding === "br"
      // quality 4: most of brotli's ratio on JSON at a fraction of the default (11) cost
      ? await brotliAsync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
      : await gzipAsync(raw, { level: 6 });
    out.set("Content-Encoding", encoding);
    out.set("Content-Length", String(body.length));
    const etag = out.get("etag");
    if (etag && !etag.startsWith("W/")) out.set("ETag", `W/${etag}`);
    c.res = undefined;
    c.res = new Response(body, { status: res.status, statusText: res.statusText, headers: out });
  };
}
