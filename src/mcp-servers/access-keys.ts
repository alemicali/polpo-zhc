/**
 * Access keys of a public hosted MCP server: one per client, kept as a SHA-256 (the key is shown once).
 * A client sends it as `Authorization: Bearer <key>`, `X-API-Key: <key>`, or — for clients that only
 * take a URL — `?key=<key>` on the endpoint.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { McpServerAccessKeyRecord } from "./types.js";

export const hashAccessKey = (key: string): string => createHash("sha256").update(key, "utf8").digest("hex");

/** The key a request carries (header first, then the query string). */
export function accessKeyOf(request: Request): string | undefined {
  const auth = request.headers.get("authorization")?.trim();
  if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim() || undefined;
  const header = request.headers.get("x-api-key")?.trim();
  if (header) return header;
  try { return new URL(request.url).searchParams.get("key")?.trim() || undefined; } catch { return undefined; }
}

/** The stored key the given one matches (constant-time comparison of the hashes). */
export function matchAccessKey(keys: McpServerAccessKeyRecord[] | undefined, key: string | undefined): McpServerAccessKeyRecord | undefined {
  if (!key || !keys?.length) return undefined;
  const given = Buffer.from(hashAccessKey(key), "hex");
  return keys.find((k) => {
    const stored = Buffer.from(k.hash, "hex");
    return stored.length === given.length && timingSafeEqual(stored, given);
  });
}
