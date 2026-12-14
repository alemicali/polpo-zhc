/**
 * HTTP for untrusted callers (an agent endpoint's user turn): only the public internet.
 *
 * Unlike assertUrlAllowed (a hostname check before fetch), every connection is checked on the
 * address it actually opens: the DNS answer is validated inside the socket's own lookup, so a name
 * that resolves to a private address (localhost aliases, *.ts.net, rebinding) is refused, and so is
 * every redirect hop. Loopback, private, link-local, CGNAT / Tailscale (100.64.0.0/10), multicast,
 * reserved and documentation ranges are refused, IPv4 and IPv6 (mapped and NAT64 forms included).
 * No environment proxies, no cookies, no credentials of the instance.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["100::", 64], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, bits, "ipv6");

/** The IPv4 address an IPv6 one carries (mapped ::ffff:a.b.c.d, NAT64 64:ff9b::/96, compatible ::a.b.c.d). */
function embeddedIPv4(ip: string): string | undefined {
  const lower = ip.toLowerCase();
  const dotted = /^(?:::ffff:|::ffff:0:|64:ff9b::|::)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted) return dotted[1];
  const hex = /^(?:::ffff:|64:ff9b::|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const hi = parseInt(hex[1]!, 16), lo = parseInt(hex[2]!, 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return undefined;
}

/** True for an address on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !blocked.check(ip, "ipv4");
  if (family === 6) {
    const v4 = embeddedIPv4(ip);
    if (v4) return isIP(v4) === 4 && !blocked.check(v4, "ipv4");
    return !blocked.check(ip, "ipv6");
  }
  return false;
}

export class PublicFetchError extends Error {}

/** A socket lookup that answers only with public addresses: any private answer refuses the name. */
function publicLookup(hostname: string, options: any, callback: any): void {
  const cb = typeof options === "function" ? options : callback;
  const opts = typeof options === "object" && options ? options : {};
  dnsLookup(hostname, { all: true, family: opts.family ?? 0 }, (err, addresses: LookupAddress[]) => {
    if (err) return cb(err);
    if (!addresses.length) return cb(new PublicFetchError(`${hostname} has no address`));
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (bad) return cb(new PublicFetchError(`Blocked: ${hostname} resolves to a non-public address`));
    if (opts.all) return cb(null, addresses);
    cb(null, addresses[0]!.address, addresses[0]!.family);
  });
}

export interface PublicFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBytes?: number;
  maxRedirects?: number;
}

export interface PublicFetchResult {
  status: number;
  statusText: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  truncated: boolean;
  url: string;
}

/** Headers a caller may not set: hop-by-hop and routing ones. */
const FORBIDDEN_HEADERS = new Set(["host", "connection", "proxy-authorization", "proxy-connection", "transfer-encoding", "upgrade", "te", "keep-alive", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip"]);

function checkUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new PublicFetchError(`Invalid URL: ${raw}`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new PublicFetchError("Only http:// and https:// URLs");
  if (url.username || url.password) throw new PublicFetchError("URLs with credentials are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) throw new PublicFetchError(`Blocked: ${host} is not a public address`);
  if (!isIP(host) && (/^localhost$/i.test(host) || /\.(localhost|local|internal|lan|home|ts\.net)$/i.test(host))) {
    throw new PublicFetchError(`Blocked: ${host} is not a public host`);
  }
  return url;
}

function once(url: URL, o: PublicFetchOptions, method: string, body: string | undefined): Promise<PublicFetchResult> {
  const maxBytes = o.maxBytes ?? 5_000_000;
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.headers ?? {})) if (!FORBIDDEN_HEADERS.has(k.toLowerCase())) headers[k] = v;
    if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method, headers, lookup: publicLookup as any, agent: false, signal: o.signal,
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0, truncated = false;
      res.on("data", (chunk: Buffer) => {
        if (truncated) return;
        size += chunk.length;
        if (size > maxBytes) { truncated = true; chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes))); res.destroy(); return; }
        chunks.push(chunk);
      });
      const done = () => resolve({ status: res.statusCode ?? 0, statusText: res.statusMessage ?? "", headers: res.headers, body: Buffer.concat(chunks), truncated, url: url.toString() });
      res.on("end", done);
      res.on("close", () => { if (truncated) done(); });
      res.on("error", (err) => (truncated ? done() : reject(err)));
    });
    req.setTimeout(o.timeoutMs ?? 30_000, () => req.destroy(new PublicFetchError("Timed out")));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** fetch for the public internet only, following up to `maxRedirects` redirects (each one checked). */
export async function publicFetch(rawUrl: string, o: PublicFetchOptions = {}): Promise<PublicFetchResult> {
  let url = checkUrl(rawUrl);
  let method = (o.method ?? "GET").toUpperCase();
  let body = o.body;
  for (let hop = 0; ; hop++) {
    const res = await once(url, o, method, body);
    const location = res.headers.location;
    if (res.status >= 300 && res.status < 400 && location && res.status !== 304) {
      if (hop >= (o.maxRedirects ?? 5)) throw new PublicFetchError("Too many redirects");
      const next = checkUrl(new URL(location, url).toString());
      // credentials never follow a redirect to another origin
      if (next.origin !== url.origin && o.headers) {
        o = { ...o, headers: Object.fromEntries(Object.entries(o.headers).filter(([k]) => !/^(authorization|cookie)$/i.test(k))) };
      }
      url = next;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) { method = "GET"; body = undefined; }
      continue;
    }
    return res;
  }
}
