/**
 * The files of a multipart request (HttpToolSpec.files): bytes given in base64, or downloaded from a
 * public https URL. The download carries no credential of the server, never reaches a loopback /
 * private / metadata address (the connection goes to the very address that was checked: no DNS
 * rebinding), follows at most 3 redirects (each checked again) and stops at the size limit.
 */
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import { authorizeDestination, type Resolver } from "../sandbox/net-proxy.js";
import { DEFAULT_FILE_PART_BYTES, MAX_FILE_PART_BYTES, type HttpFilePart } from "./types.js";
import { renderString, type TemplateScope } from "./template.js";

export class FilePartError extends Error {}

export interface FilePart { bytes: Buffer; filename: string; contentType: string }

/** Replaces the network in tests (and in suites with HTTP mocks). */
export type FileFetch = (input: string, init: RequestInit) => Promise<Response>;

const MAX_REDIRECTS = 3;
const mb = (n: number) => `${Math.round(n / 1024 / 1024 * 10) / 10} MB`;

/** The type the bytes show (the ones listings use); undefined when unknown. */
export function sniffType(b: Buffer): string | undefined {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (/^GIF8[79]a/.test(b.toString("latin1", 0, 6))) return "image/gif";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (b.toString("latin1", 0, 5) === "%PDF-") return "application/pdf";
  if (b.toString("latin1", 4, 8) === "ftyp") {
    const brand = b.toString("latin1", 8, 12);
    if (/^(heic|heix|mif1)/.test(brand)) return "image/heic";
    if (/^avif/.test(brand)) return "image/avif";
    return brand === "qt  " ? "video/quicktime" : "video/mp4";
  }
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return "application/zip";
  return undefined;
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic", "image/avif": "avif",
  "application/pdf": "pdf", "application/zip": "zip", "video/mp4": "mp4", "video/quicktime": "mov",
};

function decodeBase64(raw: string, field: string, max: number): Buffer {
  const text = raw.replace(/^data:[^,]*;base64,/i, "").replace(/\s+/g, "");
  if (!text || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) throw new FilePartError(`${field}: the content is not base64`);
  if (text.length * 0.75 > max + 3) throw new FilePartError(`${field}: the file is over ${mb(max)}`);
  return Buffer.from(text, "base64");
}

/** The address to connect to for a public https URL (throws when it may not be reached). */
async function checkPublic(url: URL, field: string, resolve?: Resolver): Promise<string> {
  if (url.protocol !== "https:") throw new FilePartError(`${field}: only public https URLs can be downloaded`);
  if (url.username || url.password) throw new FilePartError(`${field}: the URL must not carry credentials`);
  const auth = await authorizeDestination({ mode: "open" }, url.hostname, Number(url.port || 443), resolve);
  if (auth.ok) return auth.address;
  throw new FilePartError("reason" in auth ? `${field}: ${url.hostname} is a private or local address, which is never downloaded from` : `${field}: cannot resolve ${url.hostname}`);
}

function getPinned(url: URL, address: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((done, reject) => {
    const req = httpsRequest(url, {
      method: "GET", signal, headers: { accept: "*/*", "user-agent": "Polpo" },
      lookup: (_host, options, cb) => {
        const family = isIP(address) === 6 ? 6 : 4;
        if (options.all) (cb as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address, family }]);
        else cb(null, address, family);
      },
    }, done);
    req.on("error", reject);
    req.end();
  });
}

async function readAll(chunks: AsyncIterable<Uint8Array>, field: string, max: number): Promise<Buffer> {
  const out: Buffer[] = [];
  let size = 0;
  for await (const c of chunks) {
    size += c.byteLength;
    if (size > max) throw new FilePartError(`${field}: the file is over ${mb(max)}`);
    out.push(Buffer.from(c));
  }
  return Buffer.concat(out);
}

/** Download a public file. */
export async function downloadPublicFile(raw: string, o: { field: string; maxBytes: number; signal: AbortSignal; resolve?: Resolver; fetch?: FileFetch }): Promise<{ bytes: Buffer; url: URL; contentType?: string }> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new FilePartError(`${o.field}: "${raw.slice(0, 200)}" is not a URL`); }
  for (let hop = 0; ; hop++) {
    const address = await checkPublic(url, o.field, o.resolve);
    let status: number;
    let location: string | undefined;
    let contentType: string | undefined;
    let body: AsyncIterable<Uint8Array>;
    let close: () => void;
    try {
      if (o.fetch) {
        const res = await o.fetch(url.toString(), { method: "GET", redirect: "manual", signal: o.signal });
        status = res.status;
        location = res.headers.get("location") ?? undefined;
        contentType = res.headers.get("content-type") ?? undefined;
        body = (res.body ?? new Blob([]).stream()) as unknown as AsyncIterable<Uint8Array>;
        close = () => { void res.body?.cancel().catch(() => undefined); };
      } else {
        const res = await getPinned(url, address, o.signal);
        status = res.statusCode ?? 0;
        location = res.headers.location;
        contentType = res.headers["content-type"];
        body = res;
        close = () => { res.destroy(); };
      }
    } catch (err) {
      throw new FilePartError(`${o.field}: the download from ${url.hostname} failed (${o.signal.aborted ? "timed out" : (err as Error).message})`);
    }
    if (status >= 300 && status < 400 && location) {
      close();
      if (hop >= MAX_REDIRECTS) throw new FilePartError(`${o.field}: too many redirects`);
      try { url = new URL(location, url); } catch { throw new FilePartError(`${o.field}: ${url.hostname} redirected to an invalid URL`); }
      continue;
    }
    if (status < 200 || status >= 300) { close(); throw new FilePartError(`${o.field}: ${url.hostname} answered ${status}`); }
    try {
      return { bytes: await readAll(body, o.field, o.maxBytes), url, ...(contentType ? { contentType: contentType.split(";")[0]!.trim().toLowerCase() } : {}) };
    } catch (err) {
      if (err instanceof FilePartError) { close(); throw err; }
      throw new FilePartError(`${o.field}: the download from ${url.hostname} failed (${o.signal.aborted ? "timed out" : (err as Error).message})`);
    }
  }
}

/** Load one file part from the input (undefined: none given). */
export async function loadFilePart(field: string, part: HttpFilePart, scope: TemplateScope, o: { signal: AbortSignal; resolve?: Resolver; fetch?: FileFetch }): Promise<FilePart | undefined> {
  const max = Math.min(part.maxBytes ?? DEFAULT_FILE_PART_BYTES, MAX_FILE_PART_BYTES);
  const base64 = part.base64 ? renderString(part.base64, scope) : undefined;
  const from = part.url ? renderString(part.url, scope) : undefined;
  if (!base64 && !from) return undefined;
  let bytes: Buffer;
  let declared: string | undefined;
  let name: string | undefined;
  if (base64) {
    bytes = decodeBase64(base64, field, max);
    declared = /^data:([^;,]+)/i.exec(base64)?.[1]?.toLowerCase();
  } else {
    const d = await downloadPublicFile(from!, { field, maxBytes: max, ...o });
    bytes = d.bytes;
    declared = d.contentType;
    try { name = decodeURIComponent(d.url.pathname.split("/").pop() ?? ""); } catch { /* keep none */ }
  }
  if (!bytes.length) throw new FilePartError(`${field}: the file is empty`);
  // what the bytes say wins over what the sender declares
  const contentType = sniffType(bytes) ?? declared ?? "application/octet-stream";
  if (part.accept?.length && !part.accept.some((a) => contentType.startsWith(a))) throw new FilePartError(`${field}: it is ${contentType}, not ${part.accept.join(" or ")}`);
  const given = part.filename ? renderString(part.filename, scope) : undefined;
  const filename = (given || name || "").replace(/[\\/\r\n"\0]/g, "_").slice(0, 150) || `${field}${EXTENSIONS[contentType] ? `.${EXTENSIONS[contentType]}` : ""}`;
  return { bytes, filename, contentType };
}

/** An input to show or keep in records: long base64 strings become "[file, 1.2 MB]". */
export function withoutFileContents<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (v.length < 2000 || !/^(data:[^,]{0,100};base64,)?[A-Za-z0-9+/_=\r\n-]+$/.test(v)) return v;
      const bytes = Math.floor(v.length * 0.75);
      return `[file, ${bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : mb(bytes)}]`;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}
