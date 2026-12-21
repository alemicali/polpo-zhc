/**
 * The public endpoint: POLPO_PUBLIC_URL/mcp/servers/<id>, Streamable HTTP (stateless, JSON
 * responses), MCP compliant (initialize, tools/list with annotations and outputSchema, tools/call
 * with structured content, resources for MCP Apps widgets).
 *
 * Anyone with the URL may call it, and calls run with the instance's credentials, so:
 * - only servers marked public, deployed and not switched off answer (others: 404, the same as a
 *   server that does not exist);
 * - destructive / approval tools are neither listed nor callable unless the tool says publicCallable;
 * - per-IP and global rate limits (requests per minute; 429 with Retry-After);
 * - every tool call is logged with the caller's address; request bodies are capped;
 * - with requireKey (on by itself with the first access key) a call needs one of the server's keys:
 *   `Authorization: Bearer <key>`, `X-API-Key`, or `?key=` (401 otherwise); the key's name is logged;
 * - with publicWrites "approval" (only with requireKey), a keyed caller also sees the destructive /
 *   approval tools, and each such call waits for a person's approval in Polpo.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createHostedMcpServer, type HostedRuntimeDeps } from "./runtime.js";
import { McpServerStore } from "./store.js";
import { accessKeyOf, matchAccessKey } from "./access-keys.js";
import { DEFAULT_RATE_LIMITS, MCP_SERVER_ID_PATTERN, type PublicRateLimits } from "./types.js";

export const PUBLIC_MCP_SERVERS_PATH = "/mcp/servers";
const MAX_BODY_BYTES = 1024 * 1024;
const WINDOW_MS = 60_000;

/** Sliding one-minute windows per key. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Record a hit when under `limit`; else the ms until the next one is allowed. */
  take(key: string, limit: number): { ok: true } | { ok: false; retryAfterMs: number } {
    const t = this.now();
    const list = (this.hits.get(key) ?? []).filter((x) => t - x < WINDOW_MS);
    if (list.length >= limit) {
      this.hits.set(key, list);
      return { ok: false, retryAfterMs: Math.max(1, WINDOW_MS - (t - list[0]!)) };
    }
    list.push(t);
    this.hits.set(key, list);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((x) => t - x < WINDOW_MS)) this.hits.delete(k);
    return { ok: true };
  }
}

export interface PublicMcpOptions {
  serverId: string;
  ip: string;
  deps: HostedRuntimeDeps;
  limiter: RateLimiter;
  log?: (line: string) => void;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function rpcError(status: number, message: string, headers: Record<string, string> = {}) {
  return json(status, { jsonrpc: "2.0", error: { code: status === 429 ? -32029 : -32000, message }, id: null }, headers);
}

export async function handlePublicMcpRequest(request: Request, opts: PublicMcpOptions): Promise<Response> {
  const { serverId, ip, deps, limiter } = opts;
  const store = new McpServerStore(deps.polpoDir);
  const meta = MCP_SERVER_ID_PATTERN.test(serverId) ? store.meta(serverId) : undefined;
  // a private server does not exist from the outside
  if (!meta || meta.visibility !== "public") return rpcError(404, "No such MCP server");
  if (meta.disabled) return rpcError(503, "This MCP server is switched off");
  if (request.method === "GET" || request.method === "DELETE") {
    // stateless: no server-initiated stream, no sessions to end
    return rpcError(405, "Method not allowed: POST JSON-RPC messages to this endpoint", { allow: "POST" });
  }
  if (request.method !== "POST") return rpcError(405, "Method not allowed", { allow: "POST" });
  const limits: PublicRateLimits = meta.rateLimits ?? DEFAULT_RATE_LIMITS;
  for (const [key, limit] of [[`ip:${serverId}:${ip}`, limits.perIpPerMinute], [`all:${serverId}`, limits.globalPerMinute]] as const) {
    const r = limiter.take(key, limit);
    if (!r.ok) {
      opts.log?.(`public ${serverId}: rate limited ${ip} (${key.startsWith("ip:") ? "per IP" : "global"})`);
      return rpcError(429, "Too many requests: slow down", { "retry-after": String(Math.ceil(r.retryAfterMs / 1000)) });
    }
  }
  let caller = "";
  let keyName: string | undefined;
  if (meta.requireKey) {
    const key = matchAccessKey(meta.accessKeys, accessKeyOf(request));
    if (!key) {
      opts.log?.(`public ${serverId}: refused ${ip} (no valid access key)`);
      return rpcError(401, "This MCP server needs an access key: send Authorization: Bearer <key> (or X-API-Key, or ?key= on the URL)", { "www-authenticate": 'Bearer realm="polpo-mcp-server"' });
    }
    caller = ` key "${key.name}"`;
    keyName = key.name;
    // when it was last used, at most once every 5 minutes (a meta write per call would be wasteful)
    if (!key.lastUsedAt || Date.now() - Date.parse(key.lastUsedAt) > 5 * 60_000) {
      const fresh = store.meta(serverId);
      if (fresh) store.saveMeta({ ...fresh, accessKeys: (fresh.accessKeys ?? []).map((k) => (k.id === key.id ? { ...k, lastUsedAt: new Date().toISOString() } : k)) });
    }
  }
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) return rpcError(413, "Request too large");
  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) return rpcError(413, "Request too large");
  const publicWrites = meta.publicWrites === "approval" && keyName !== undefined;
  const server = createHostedMcpServer({
    serverId, source: "public", ip,
    ...(keyName !== undefined ? { requestedBy: `public key "${keyName}" (${ip})` } : {}),
    ...(publicWrites ? { publicWrites: true } : {}),
  }, deps);
  if (!server) return rpcError(404, "No such MCP server");
  opts.log?.(`public ${serverId} ${ip}${caller}: ${describe(body)}`);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    const forwarded = new Request(request.url, { method: "POST", headers: request.headers, body });
    return await transport.handleRequest(forwarded);
  } finally {
    void server.close().catch(() => undefined);
  }
}

function describe(body: string): string {
  try {
    const msgs = ([] as Array<{ method?: string; params?: { name?: string } }>).concat(JSON.parse(body));
    return msgs.map((m) => (m.method === "tools/call" ? `tools/call ${m.params?.name ?? "?"}` : m.method ?? "response")).join(", ");
  } catch { return "invalid JSON"; }
}
