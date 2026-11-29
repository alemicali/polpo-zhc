/**
 * Direct browsing of buckets: Files, the files API and the file tools reach a bucket that is not
 * mounted on this server (it cannot mount: NoNewPrivileges, no /dev/fuse… or its settings say
 * browse: "direct") through rclone remote commands — lsjson, cat, rcat, moveto, deletefile, purge,
 * mkdir, rmdir — with the same remote the mount uses: RCLONE_CONFIG_POLPO_* variables built from
 * the vault entry, passed to the child only (never on its command line, in a file or in logs).
 *
 * Every operation is checked against the entry (read-only, grants, prefix) like the storage_*
 * tools. Directory listings are cached briefly (and dropped on writes made through Polpo), image
 * thumbnails are cached on disk (bounded, least recently used first out). rclone runs with a
 * concurrency limit and timeouts, so a slow remote never blocks the server.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import {
  assertStorageAccess,
  normalizeStoragePath,
  storageAccessFor,
  type StorageCredentials,
  type StorageEntry,
} from "@polpo-ai/core/storage-registry";
import { childEnv, findBinary, rcloneRemoteEnv, rcloneRemotePath, RCLONE_REMOTE } from "./rclone.js";

export type DirectErrorStatus = 400 | 403 | 404 | 409 | 502 | 503 | 504;

/** A failure with the HTTP status the files API answers with, and a message people can act on. */
export class DirectStorageError extends Error {
  constructor(message: string, readonly status: DirectErrorStatus) {
    super(message);
    this.name = "DirectStorageError";
  }
}

export interface DirectEntry {
  name: string;
  type: "file" | "directory";
  size?: number;
  modifiedAt?: string;
}

export interface DirectStat {
  type: "file" | "directory";
  size: number;
  modifiedAt?: string;
}

export interface DirectSearchResult {
  name: string;
  /** Relative to the folder searched. */
  path: string;
  type: "file" | "directory";
}

/**
 * One bucket browsed directly, bound for a caller (a person or Polpo: full access unless the entry
 * is read-only), as the files API and the file tools use it. Keys are relative to the volume root.
 */
export interface DirectVolume {
  /** The entry's name and slug. */
  name: string;
  slug: string;
  /** The volume's directory on this server (not mounted): paths under it map to keys. */
  root: string;
  /** The key the asked path maps to ("" = the volume root). */
  key: string;
  readOnly: boolean;
  list(key: string): Promise<DirectEntry[]>;
  stat(key: string): Promise<DirectStat | null>;
  open(key: string, range?: { offset?: number; count?: number }): Promise<Readable>;
  readBuffer(key: string, maxBytes: number): Promise<Buffer>;
  write(key: string, data: Uint8Array): Promise<void>;
  mkdir(key: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
  remove(key: string, opts: { type: "file" | "directory"; recursive?: boolean }): Promise<void>;
  thumbnail(key: string): Promise<Buffer | null>;
  search(key: string, query: string, limit: number): Promise<DirectSearchResult[]>;
}

/** True for errors of direct browsing (they carry the HTTP status to answer with). */
export function isDirectStorageError(error: unknown): error is DirectStorageError {
  return error instanceof Error && error.name === "DirectStorageError" && typeof (error as DirectStorageError).status === "number";
}

export interface DirectBrowserOptions {
  polpoDir: string;
  credentialsFor(entry: StorageEntry): Promise<StorageCredentials | undefined>;
  /** rclone binary (default: rclone on PATH; tests use a fake one). */
  rcloneBinary?: string;
  /** How long a directory listing is reused (default 45 s). */
  listTtlMs?: number;
  /** Listing, stat, small reads, deleting a file (default 30 s). */
  timeoutMs?: number;
  /** Uploads, moves, deleting a folder (default 15 min). */
  transferTimeoutMs?: number;
  /** Streamed reads: stopped after this long without data (default 60 s). */
  idleTimeoutMs?: number;
  /** rclone processes at once, across buckets (default 6). */
  maxConcurrent?: number;
  /** How long a request waits for a free slot before "busy" (default 20 s). */
  queueTimeoutMs?: number;
  /** Disk used by cached thumbnails (default 256 MB). */
  thumbCacheMaxBytes?: number;
  /** Images larger than this get no thumbnail (default 30 MB). */
  thumbMaxSourceBytes?: number;
  /** Longest side of a thumbnail (default 320 px). */
  thumbSize?: number;
}

interface CachedListing {
  version: string;
  at: number;
  entries: DirectEntry[];
}

/** rclone lsjson item. */
interface LsjsonItem {
  Path?: string;
  Name?: string;
  Size?: number;
  ModTime?: string;
  IsDir?: boolean;
}

const MAX_CACHED_LISTINGS = 500;
/** Listings above this many bytes of JSON are refused (a folder with ~200k objects). */
const MAX_LISTING_BYTES = 64 * 1024 * 1024;

/** Concurrency limit with a bounded wait. */
class Slots {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly max: number) {}

  acquire(timeoutMs: number): Promise<() => void> {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolvePromise, reject) => {
      const grant = () => {
        clearTimeout(timer);
        this.active++;
        resolvePromise(this.releaser());
      };
      const timer = setTimeout(() => {
        const index = this.waiting.indexOf(grant);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(new DirectStorageError("The bucket is busy (too many requests at once): try again in a moment", 503));
      }, timeoutMs);
      timer.unref?.();
      this.waiting.push(grant);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.waiting.shift()?.();
    };
  }
}

/** Parent of a key ("" for top-level keys). */
export function parentKey(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash < 0 ? "" : key.slice(0, slash);
}

function baseName(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}

/** S3 "folders" have no real modification time (rclone reports a placeholder). */
function fileTime(item: LsjsonItem): string | undefined {
  if (!item.ModTime) return undefined;
  const time = Date.parse(item.ModTime);
  if (!Number.isFinite(time) || time <= Date.UTC(2000, 0, 2)) return undefined;
  return new Date(time).toISOString();
}

function toEntry(item: LsjsonItem): DirectEntry {
  const name = item.Name ?? baseName(item.Path ?? "");
  if (item.IsDir) return { name, type: "directory" };
  const modifiedAt = fileTime(item);
  return { name, type: "file", size: Math.max(0, item.Size ?? 0), ...(modifiedAt ? { modifiedAt } : {}) };
}

/** Remove secrets from rclone output before it reaches a message. */
function scrub(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
  return out;
}

/** The meaningful part of rclone's error output: last lines, without timestamps and levels. */
function errorText(stderr: string): string {
  return stderr.split("\n")
    .map((line) => line.replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\s+/, "").replace(/^(ERROR|NOTICE|CRITICAL|Failed to \w+)\s*:\s*/i, "").trim())
    .filter(Boolean)
    .slice(-2)
    .join(" | ")
    .slice(0, 400);
}

/** rclone exit code + error output → a DirectStorageError. */
export function rcloneFailure(code: number | null, stderr: string, what: string): DirectStorageError {
  const text = errorText(stderr);
  // rclone exit codes: 3 directory not found, 4 file not found
  if (code === 3 || code === 4 || /directory not found|object not found|file not found|NoSuchKey|not found/i.test(text) && !/NoSuchBucket|bucket.*not found/i.test(text)) {
    return new DirectStorageError(`${what}: not found`, 404);
  }
  if (/NoSuchBucket|bucket.*(not found|does not exist)/i.test(text)) return new DirectStorageError(`${what}: the bucket does not exist (check its name and endpoint)`, 502);
  if (/AccessDenied|Forbidden|\b403\b|SignatureDoesNotMatch|InvalidAccessKeyId|Unauthorized|\b401\b/i.test(text)) {
    return new DirectStorageError(`${what}: the bucket refused access (check its keys): ${text}`, 502);
  }
  if (/no such host|connection refused|i\/o timeout|dial tcp|TLS handshake|network is unreachable|context deadline exceeded/i.test(text)) {
    return new DirectStorageError(`${what}: the bucket cannot be reached: ${text}`, 502);
  }
  return new DirectStorageError(`${what}: ${text || `rclone exited with code ${code}`}`, 502);
}

export class DirectStorageBrowser {
  private readonly slots: Slots;
  private readonly listings = new Map<string, CachedListing>();
  private readonly inflight = new Map<string, Promise<DirectEntry[]>>();
  private readonly thumbsInflight = new Map<string, Promise<Buffer | null>>();
  /** Thumbnail cache index (file name → bytes, last use), loaded from disk on first use. */
  private thumbIndex?: Map<string, { size: number; usedAt: number }>;
  private thumbIndexLoading?: Promise<Map<string, { size: number; usedAt: number }>>;

  constructor(private readonly opts: DirectBrowserOptions) {
    this.slots = new Slots(Math.max(1, opts.maxConcurrent ?? 6));
  }

  /** The operations on one entry, for a caller (`agent` undefined: a person or Polpo). */
  bind(entry: StorageEntry, root: string, key: string, agent?: string): DirectVolume {
    return {
      name: entry.name,
      slug: entry.slug,
      root,
      key,
      readOnly: storageAccessFor(entry, agent)?.access !== "write",
      list: (k) => this.list(entry, k, agent),
      stat: (k) => this.stat(entry, k, agent),
      open: (k, range) => this.open(entry, k, range, agent),
      readBuffer: (k, maxBytes) => this.readBuffer(entry, k, { maxBytes }, agent),
      write: (k, data) => this.write(entry, k, data, agent),
      mkdir: (k) => this.mkdir(entry, k, agent),
      move: (from, to) => this.move(entry, from, to, agent),
      remove: (k, opts) => this.remove(entry, k, opts, agent),
      thumbnail: (k) => this.thumbnail(entry, k, agent),
      search: (k, query, limit) => this.search(entry, k, query, limit, agent),
    };
  }

  get thumbDir(): string {
    return join(this.opts.polpoDir, "cache", "storage-direct", "thumbs");
  }

  // ── Reading ────────────────────────────────────────────────────────

  /** The folder's entries (cached for a short while). `agent`: undefined = a person / Polpo. */
  async list(entry: StorageEntry, path: string, agent?: string): Promise<DirectEntry[]> {
    const dir = this.checkRead(entry, path, agent);
    const grant = storageAccessFor(entry, agent)!;
    // Above the grant prefix (e.g. the root for an agent limited to clients/acme/): only the way in
    if (grant.prefix && !`${dir}/`.startsWith(grant.prefix)) {
      const rest = grant.prefix.slice(dir ? dir.length + 1 : 0);
      return [{ name: rest.split("/")[0]!, type: "directory" }];
    }
    return this.listing(entry, dir);
  }

  /** What a path is, or null when it does not exist. The volume root is always a folder. */
  async stat(entry: StorageEntry, path: string, agent?: string): Promise<DirectStat | null> {
    const key = this.checkRead(entry, path, agent);
    if (!key) return { type: "directory", size: 0 };
    // From the parent's listing (usually cached: it was just shown). Not `lsjson --stat`: on
    // buckets any missing path "exists" as an empty folder there.
    let siblings: DirectEntry[];
    try {
      siblings = await this.listing(entry, parentKey(key));
    } catch (error) {
      if (error instanceof DirectStorageError && error.status === 404) return null;
      throw error;
    }
    const found = siblings.find((item) => item.name === baseName(key));
    return found ? { type: found.type, size: found.size ?? 0, ...(found.modifiedAt ? { modifiedAt: found.modifiedAt } : {}) } : null;
  }

  /** At most `maxBytes` of a file, from `offset`. */
  async readBuffer(entry: StorageEntry, path: string, opts: { maxBytes: number; offset?: number }, agent?: string): Promise<Buffer> {
    const key = this.checkFile(entry, path, agent, "read");
    const args = ["cat", this.remote(entry, key), "--count", String(Math.max(0, Math.floor(opts.maxBytes)))];
    if (opts.offset) args.push("--offset", String(Math.floor(opts.offset)));
    return this.run(entry, args, { what: `Reading ${key}`, maxOutput: opts.maxBytes });
  }

  /**
   * A file's bytes as a stream (a range when `count` is given). The rclone child holds a slot
   * until the stream ends or is dropped; it stops after `idleTimeoutMs` without data.
   */
  async open(entry: StorageEntry, path: string, range: { offset?: number; count?: number } = {}, agent?: string): Promise<Readable> {
    const key = this.checkFile(entry, path, agent, "read");
    const args = ["cat", this.remote(entry, key)];
    if (range.offset) args.push("--offset", String(Math.floor(range.offset)));
    if (range.count !== undefined) args.push("--count", String(Math.floor(range.count)));
    const { child, release, stderr } = await this.spawnRclone(entry, args);
    const out = child.stdout!;
    const idleMs = this.opts.idleTimeoutMs ?? 60_000;
    let idle = setTimeout(() => stop(new DirectStorageError(`Reading ${key}: the bucket stopped sending data`, 504)), idleMs);
    const stop = (error?: Error) => {
      clearTimeout(idle);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (error && !out.destroyed) out.destroy(error);
    };
    out.on("data", () => {
      clearTimeout(idle);
      idle = setTimeout(() => stop(new DirectStorageError(`Reading ${key}: the bucket stopped sending data`, 504)), idleMs);
    });
    // The reader went away (download cancelled): stop rclone
    out.once("close", () => { clearTimeout(idle); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    child.once("close", (code, signal) => {
      clearTimeout(idle);
      release();
      if (code !== 0 && !signal && !out.destroyed) out.destroy(rcloneFailure(code, stderr(), `Reading ${key}`));
    });
    return out;
  }

  /** Files and folders whose name or path contains `query` (case-insensitive), under `path`. */
  async search(entry: StorageEntry, path: string, query: string, limit: number, agent?: string): Promise<DirectSearchResult[]> {
    const dir = this.checkRead(entry, path, agent);
    const grant = storageAccessFor(entry, agent)!;
    const out = await this.run(entry, ["lsjson", "-R", "--max-depth", "10", "--fast-list", this.remote(entry, dir), "--no-mimetype", "--use-server-modtime"],
      { what: `Searching ${dir || "the bucket"}`, maxOutput: 16 * 1024 * 1024, truncate: true });
    const q = query.toLowerCase();
    const results: DirectSearchResult[] = [];
    for (const raw of out.toString("utf8").split("\n")) {
      if (results.length >= limit) break;
      const line = raw.trim().replace(/,$/, "");
      if (!line.startsWith("{")) continue;
      let item: LsjsonItem;
      try { item = JSON.parse(line) as LsjsonItem; } catch { continue; }
      const rel = item.Path ?? "";
      const name = item.Name ?? baseName(rel);
      if (!rel || name.startsWith(".")) continue;
      if (grant.prefix && !`${dir ? `${dir}/` : ""}${rel}/`.startsWith(grant.prefix) && !grant.prefix.startsWith(`${dir ? `${dir}/` : ""}${rel}/`)) continue;
      if (!q || name.toLowerCase().includes(q) || rel.toLowerCase().includes(q)) {
        results.push({ name, path: rel, type: item.IsDir ? "directory" : "file" });
      }
    }
    return results;
  }

  // ── Writing ────────────────────────────────────────────────────────

  /** Create or replace a file. */
  async write(entry: StorageEntry, path: string, data: Uint8Array, agent?: string): Promise<void> {
    const key = this.checkFile(entry, path, agent, "write");
    try {
      await this.run(entry, ["rcat", this.remote(entry, key)], { what: `Writing ${key}`, input: data, timeoutMs: this.transferTimeout() });
    } finally {
      this.invalidate(entry, key);
    }
  }

  /** Create a folder (a directory marker object, so it shows before anything is put in it). */
  async mkdir(entry: StorageEntry, path: string, agent?: string): Promise<void> {
    const key = this.checkFile(entry, path, agent, "write");
    try {
      await this.run(entry, ["mkdir", this.remote(entry, key)], { what: `Creating ${key}` });
    } finally {
      this.invalidate(entry, key);
    }
  }

  /** Rename or move a file or a folder (a folder: every object under it). */
  async move(entry: StorageEntry, from: string, to: string, agent?: string): Promise<void> {
    const source = this.checkFile(entry, from, agent, "write");
    const target = this.checkFile(entry, to, agent, "write");
    try {
      await this.run(entry, ["moveto", this.remote(entry, source), this.remote(entry, target)], { what: `Moving ${source}`, timeoutMs: this.transferTimeout() });
    } finally {
      this.invalidate(entry, source);
      this.invalidate(entry, target);
    }
  }

  /** Delete a file, an empty folder, or (recursive) a folder and everything in it. */
  async remove(entry: StorageEntry, path: string, opts: { type: "file" | "directory"; recursive?: boolean }, agent?: string): Promise<void> {
    const key = this.checkFile(entry, path, agent, "write");
    const args = opts.type === "file" ? ["deletefile", this.remote(entry, key)]
      : opts.recursive ? ["purge", this.remote(entry, key)]
      : ["rmdir", this.remote(entry, key)];
    try {
      await this.run(entry, args, { what: `Deleting ${key}`, timeoutMs: opts.type === "directory" ? this.transferTimeout() : undefined });
    } finally {
      this.invalidate(entry, key);
    }
  }

  // ── Thumbnails ─────────────────────────────────────────────────────

  /**
   * A small webp of an image (cached on disk by entry, key, size and modification time), or null
   * when it cannot be made (too large, not an image sharp reads): then the original is served.
   */
  async thumbnail(entry: StorageEntry, path: string, agent?: string): Promise<Buffer | null> {
    const key = this.checkFile(entry, path, agent, "read");
    const info = await this.stat(entry, key, agent);
    if (!info || info.type !== "file") throw new DirectStorageError(`Reading ${key}: not found`, 404);
    if (info.size > (this.opts.thumbMaxSourceBytes ?? 30 * 1024 * 1024)) return null;
    const size = this.opts.thumbSize ?? 320;
    const name = `${createHash("sha256").update([entry.id, entry.bucket, entry.prefix ?? "", key, info.size, info.modifiedAt ?? "", size].join("\0")).digest("hex")}.webp`;
    const pending = this.thumbsInflight.get(name);
    if (pending) return pending;
    const work = this.makeThumbnail(entry, key, info.size, name, size).finally(() => this.thumbsInflight.delete(name));
    this.thumbsInflight.set(name, work);
    return work;
  }

  private async makeThumbnail(entry: StorageEntry, key: string, sourceBytes: number, name: string, size: number): Promise<Buffer | null> {
    const index = await this.loadThumbIndex();
    const file = join(this.thumbDir, name);
    if (index.has(name)) {
      try {
        const bytes = await readFile(file);
        const now = new Date();
        index.set(name, { size: bytes.length, usedAt: now.getTime() });
        await utimes(file, now, now).catch(() => undefined);
        return bytes;
      } catch {
        index.delete(name);
      }
    }
    const source = await this.readBuffer(entry, key, { maxBytes: sourceBytes });
    let thumb: Buffer;
    try {
      const sharp = (await import("sharp")).default;
      thumb = await sharp(source, { failOn: "none", animated: false })
        .rotate()
        .resize({ width: size, height: size, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 72 })
        .toBuffer();
    } catch {
      return null;
    }
    await mkdir(this.thumbDir, { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, thumb);
    await rename(temp, file);
    index.set(name, { size: thumb.length, usedAt: Date.now() });
    await this.evictThumbs(index, name);
    return thumb;
  }

  private loadThumbIndex(): Promise<Map<string, { size: number; usedAt: number }>> {
    if (this.thumbIndex) return Promise.resolve(this.thumbIndex);
    this.thumbIndexLoading ??= (async () => {
      const index = new Map<string, { size: number; usedAt: number }>();
      const names = await readdir(this.thumbDir).catch(() => [] as string[]);
      for (const name of names) {
        if (!name.endsWith(".webp")) {
          if (name.endsWith(".tmp")) await rm(join(this.thumbDir, name), { force: true }).catch(() => undefined);
          continue;
        }
        const s = await stat(join(this.thumbDir, name)).catch(() => null);
        if (s?.isFile()) index.set(name, { size: s.size, usedAt: s.mtimeMs });
      }
      this.thumbIndex = index;
      return index;
    })();
    return this.thumbIndexLoading;
  }

  /** Least recently used thumbnails out until the cache fits (the one just made always stays). */
  private async evictThumbs(index: Map<string, { size: number; usedAt: number }>, keep: string): Promise<void> {
    const max = this.opts.thumbCacheMaxBytes ?? 256 * 1024 * 1024;
    let total = 0;
    for (const item of index.values()) total += item.size;
    if (total <= max) return;
    const oldest = [...index.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt);
    for (const [name, item] of oldest) {
      if (total <= max) break;
      if (name === keep) continue;
      index.delete(name);
      total -= item.size;
      await rm(join(this.thumbDir, name), { force: true }).catch(() => undefined);
    }
  }

  // ── Listing cache ──────────────────────────────────────────────────

  /** Forget cached listings that a change at `path` makes stale: its folder, every folder above it and below it. */
  invalidate(entry: Pick<StorageEntry, "id">, path = ""): void {
    let key: string;
    try { key = normalizeStoragePath(path); } catch { key = ""; }
    const prefix = `${entry.id}\0`;
    const stale = (cacheKey: string) => {
      if (!cacheKey.startsWith(prefix)) return false;
      const dir = cacheKey.slice(prefix.length);
      return !key || dir === "" || key === dir || key.startsWith(`${dir}/`) || dir.startsWith(`${key}/`);
    };
    for (const cacheKey of [...this.listings.keys()]) if (stale(cacheKey)) this.listings.delete(cacheKey);
    // listings running now started before the change: later requests start new ones, and they are not cached
    for (const cacheKey of [...this.inflight.keys()]) if (stale(cacheKey)) this.inflight.delete(cacheKey);
    this.generations.set(entry.id, (this.generations.get(entry.id) ?? 0) + 1);
  }

  /** Forget everything about an entry (settings changed, removed). */
  forget(entry: Pick<StorageEntry, "id">): void {
    this.invalidate(entry, "");
  }

  private cachedListing(entry: StorageEntry, dir: string): DirectEntry[] | undefined {
    const cached = this.listings.get(`${entry.id}\0${dir}`);
    if (!cached || cached.version !== entry.updatedAt || Date.now() - cached.at > (this.opts.listTtlMs ?? 45_000)) return undefined;
    return cached.entries;
  }

  private async listing(entry: StorageEntry, dir: string): Promise<DirectEntry[]> {
    const cached = this.cachedListing(entry, dir);
    if (cached) return cached;
    const cacheKey = `${entry.id}\0${dir}`;
    const pending = this.inflight.get(cacheKey);
    if (pending) return pending;
    const generation = this.generations.get(entry.id) ?? 0;
    const work = (async () => {
      const out = await this.run(entry, ["lsjson", this.remote(entry, dir), "--no-mimetype", "--use-server-modtime"],
        { what: `Listing ${dir || entry.name}`, maxOutput: MAX_LISTING_BYTES });
      const items = JSON.parse(out.toString("utf8") || "[]") as LsjsonItem[];
      const entries = items.filter((item) => (item.Name ?? item.Path)).map(toEntry);
      // A write that happened while listing invalidated the folder: do not cache the old listing
      if ((this.generations.get(entry.id) ?? 0) === generation) {
        if (this.listings.size >= MAX_CACHED_LISTINGS) this.pruneListings();
        this.listings.set(cacheKey, { version: entry.updatedAt, at: Date.now(), entries });
      }
      return entries;
    })().finally(() => { if (this.inflight.get(cacheKey) === work) this.inflight.delete(cacheKey); });
    this.inflight.set(cacheKey, work);
    return work;
  }

  /** Bumped by every change made through Polpo (a listing that started before is not cached). */
  private readonly generations = new Map<string, number>();

  private pruneListings(): void {
    const ttl = this.opts.listTtlMs ?? 45_000;
    const now = Date.now();
    for (const [key, value] of this.listings) if (now - value.at > ttl) this.listings.delete(key);
    while (this.listings.size >= MAX_CACHED_LISTINGS) {
      const first = this.listings.keys().next().value;
      if (first === undefined) break;
      this.listings.delete(first);
    }
  }

  // ── Access checks ──────────────────────────────────────────────────

  /** A key the caller may read (folders and files). */
  private checkRead(entry: StorageEntry, path: string, agent: string | undefined): string {
    this.checkEntry(entry);
    const grant = storageAccessFor(entry, agent);
    if (!grant) throw new DirectStorageError(`Access denied: no grant on storage "${entry.name}"`, 403);
    let key: string;
    try { key = normalizeStoragePath(path); } catch (error) { throw new DirectStorageError((error as Error).message, 400); }
    // listing above the grant prefix is allowed (it shows only the way in); anything else must be inside it
    if (grant.prefix && !`${key}/`.startsWith(grant.prefix) && !key.startsWith(grant.prefix) && !grant.prefix.startsWith(`${key}/`) && key !== "") {
      throw new DirectStorageError(`Access denied: "${key}" is outside the allowed prefix "${grant.prefix}"`, 403);
    }
    return key;
  }

  /** A key the caller may read or write (files and folders below the root). */
  private checkFile(entry: StorageEntry, path: string, agent: string | undefined, need: "read" | "write"): string {
    this.checkEntry(entry);
    let key: string;
    try {
      key = assertStorageAccess(entry, agent, path, need);
    } catch (error) {
      const message = (error as Error).message;
      throw new DirectStorageError(message, /Invalid/.test(message) ? 400 : 403);
    }
    if (!key) throw new DirectStorageError(need === "write" ? "The root of a volume cannot be changed" : "A file path is required", 400);
    return key;
  }

  private checkEntry(entry: StorageEntry): void {
    if (entry.provider === "local") throw new DirectStorageError(`"${entry.name}" is a folder on this server, not a bucket`, 400);
  }

  // ── rclone ─────────────────────────────────────────────────────────

  private remote(entry: StorageEntry, key: string): string {
    return `${rcloneRemotePath(entry)}${key ? `/${key}` : ""}`;
  }

  private transferTimeout(): number {
    return this.opts.transferTimeoutMs ?? 15 * 60_000;
  }

  /** Start rclone for an entry (waits for a free slot). The caller releases the slot. */
  private async spawnRclone(entry: StorageEntry, args: string[], stdin = false): Promise<{ child: ChildProcess; release: () => void; stderr: () => string }> {
    const binary = this.opts.rcloneBinary ?? findBinary("rclone");
    if (!binary) throw new DirectStorageError("rclone is not installed on this server: the bucket cannot be browsed without a mount", 503);
    const credentials = await this.opts.credentialsFor(entry).catch(() => undefined);
    if (!credentials?.accessKeyId || !credentials.secretAccessKey) throw new DirectStorageError(`Credentials for storage "${entry.name}" are not set`, 400);
    const release = await this.slots.acquire(this.opts.queueTimeoutMs ?? 20_000);
    const env = childEnv({
      ...rcloneRemoteEnv(entry, credentials),
      // a folder made (or removed) here is a marker object, so an empty folder shows until something
      // is put in it; only for these two commands (uploads would write a marker for every parent)
      ...(args[0] === "mkdir" || args[0] === "rmdir" ? { [`RCLONE_CONFIG_${RCLONE_REMOTE.toUpperCase()}_DIRECTORY_MARKERS`]: "true" } : {}),
    });
    const fullArgs = [...args, "--config", "", "--low-level-retries", "2", "--retries", "1", "--contimeout", "10s", "--timeout", "30s", "--log-level", "ERROR"];
    let child: ChildProcess;
    try {
      child = spawn(binary, fullArgs, { env, stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"] });
    } catch (error) {
      release();
      throw new DirectStorageError(`Could not start rclone: ${(error as Error).message}`, 503);
    }
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-4_000); });
    child.once("error", () => release());
    const secrets = [credentials.accessKeyId, credentials.secretAccessKey, credentials.sessionToken];
    return { child, release, stderr: () => scrub(stderr, secrets) };
  }

  /** Run rclone to completion: its output, or a DirectStorageError. */
  private async run(entry: StorageEntry, args: string[], opts: { what: string; input?: Uint8Array; timeoutMs?: number; maxOutput?: number; truncate?: boolean }): Promise<Buffer> {
    const { child, release, stderr } = await this.spawnRclone(entry, args, !!opts.input);
    const timeoutMs = opts.timeoutMs ?? this.opts.timeoutMs ?? 30_000;
    return new Promise<Buffer>((resolvePromise, reject) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      let outcome: DirectStorageError | "truncated" | undefined;
      const timer = setTimeout(() => {
        outcome = new DirectStorageError(`${opts.what}: the bucket did not answer within ${Math.round(timeoutMs / 1000)}s`, 504);
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout!.on("data", (chunk: Buffer) => {
        if (outcome) return;
        if (opts.maxOutput !== undefined && bytes + chunk.length > opts.maxOutput) {
          chunks.push(chunk.subarray(0, opts.maxOutput - bytes));
          bytes = opts.maxOutput;
          // enough read (a range, a capped listing): stop rclone
          outcome = opts.truncate || args[0] === "cat" ? "truncated" : new DirectStorageError(`${opts.what}: too large to list here`, 502);
          child.kill("SIGKILL");
          return;
        }
        chunks.push(chunk);
        bytes += chunk.length;
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(new DirectStorageError(`Could not run rclone: ${error.message}`, 503));
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        release();
        if (outcome === "truncated") return resolvePromise(Buffer.concat(chunks));
        if (outcome) return reject(outcome);
        if (code === 0) return resolvePromise(Buffer.concat(chunks));
        reject(rcloneFailure(code, stderr(), opts.what));
      });
      if (opts.input && child.stdin) {
        child.stdin.on("error", () => undefined);
        child.stdin.end(Buffer.from(opts.input.buffer, opts.input.byteOffset, opts.input.byteLength));
      }
    });
  }
}
