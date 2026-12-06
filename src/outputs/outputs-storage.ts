/**
 * Task outputs on a bucket (settings.outputs.storage = "bucket"): the mover, the index of moved
 * files, the retry queue and the explicit migration of existing outputs.
 *
 * Layout on this server (unchanged): `<polpoDir>/output/<top>/…` where <top> is a task id (or
 * "chat", an external worker's task…). When a file is moved:
 *   1. it is streamed to the bucket (never read whole into memory) at
 *      `<entry prefix><settings prefix>/<instance>/<top>/<rel>`;
 *   2. the object is verified (HEAD: same size, and the MD5 ETag when the store gives one);
 *   3. the location is written to the index `<polpoDir>/output-index/<top>.json` (before anything
 *      is deleted: a file is never without a copy that readers can find);
 *   4. the local file is removed (unless it changed meanwhile: then it stays and is moved later).
 * Readers keep using the original path: the files API asks `locate()` when the file is not on
 * disk and streams the object (or redirects to a short-lived signed URL).
 *
 * Automatic moves happen only in bucket mode, for tasks that finish while it is on, after
 * keepLocalMinutes and once the tasks depending on them are finished too. A failure (bucket
 * unreachable, keys wrong…) keeps the files on disk and is retried with a backoff; it is logged.
 * Existing outputs move only through the explicit migration (dry run first).
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import {
  DEFAULT_OUTPUTS_KEEP_LOCAL_MINUTES, isTerminalTaskStatus, outputObjectKey, outputsInBucket,
  type OutcomeStorageLocation, type OutputsSettings, type Task, type TaskOutcome,
} from "@polpo-ai/core";

/** The largest object a single PUT may write. */
export const OUTPUT_MAX_OBJECT_BYTES = 5 * 1024 * 1024 * 1024;
/** How often the mover looks at its queue. */
const TICK_MS = 60_000;
/** A dependent still running: look again in this long. */
const DEPENDENTS_WAIT_MS = 5 * 60_000;
/** Retry backoff after a failure: 2, 4, 8… minutes, at most 6 hours. */
const MAX_BACKOFF_MS = 6 * 3600_000;

/** What the mover needs of a bucket client (S3Client implements it). */
export interface OutputObjectClient {
  put(key: string, body: { stream: Readable; length: number }, contentType?: string): Promise<{ etag?: string }>;
  head(key: string): Promise<{ size: number; etag?: string } | null>;
  get(key: string, range?: { start: number; end: number }): Promise<{ body: Readable; size: number; totalSize?: number }>;
  presignGet(key: string, expiresSeconds: number): string;
}

/** A bucket of the storage registry as the server reaches it (host keys). */
export interface OutputBucket {
  id: string;
  name: string;
  client: OutputObjectClient;
  /** The entry's own key prefix ("" or "team/…/"). */
  root: string;
}

export interface OutputsStorageDeps {
  polpoDir: () => string;
  settings: () => OutputsSettings | undefined;
  /** The default instance name in keys (the project name). */
  instance: () => string;
  /** A storage entry (id or slug) as a bucket; throws when it cannot be used. */
  bucket: (idOrSlug: string) => Promise<OutputBucket>;
  tasks?: {
    get(id: string): Promise<Task | undefined>;
    all(): Promise<Task[]>;
    updateOutcomes?(id: string, outcomes: TaskOutcome[]): Promise<unknown>;
  };
  log?: (level: "info" | "warn" | "error", message: string) => void;
  now?: () => number;
}

/** A moved file, as the index keeps it. */
export interface IndexedOutput {
  /** Storage entry id. */
  bucket: string;
  key: string;
  size: number;
  md5?: string;
  movedAt: string;
}

interface OutputIndex { version: 1; files: Record<string, IndexedOutput> }

export interface LocatedOutput extends IndexedOutput {
  /** The original absolute path. */
  path: string;
}

export interface QueueItem {
  /** The output folder (a task id). */
  top: string;
  enqueuedAt: string;
  /** Not before (keepLocalMinutes after the task finished, or the next retry). */
  readyAt: string;
  attempts: number;
  lastError?: string;
}

export interface MoveResult {
  moved: number;
  movedBytes: number;
  /** Files that stay on disk on purpose (too large, changed while uploading). */
  skipped: Array<{ path: string; reason: string }>;
  failed: Array<{ path: string; error: string }>;
}

export interface OutputsScan {
  storage: "local" | "bucket";
  bucket?: { id: string; name: string };
  /** On disk, movable now. */
  local: { dirs: number; files: number; bytes: number };
  /** On disk, in folders of tasks still running (not moved). */
  inUse: { dirs: number; files: number; bytes: number };
  /** Already in a bucket (index). */
  inBucket: { files: number; bytes: number };
}

export type MigrationState = "running" | "done" | "failed" | "cancelled";

export interface OutputsMigration {
  id: string;
  state: MigrationState;
  bucket: { id: string; name: string };
  startedAt: string;
  finishedAt?: string;
  totalFiles: number;
  totalBytes: number;
  movedFiles: number;
  movedBytes: number;
  skippedFiles: number;
  failedFiles: number;
  /** The folder being moved. */
  current?: string;
  /** The latest problems (at most 20). */
  errors: Array<{ path: string; error: string }>;
  error?: string;
}

export interface OutputsStatus {
  storage: "local" | "bucket";
  settings?: OutputsSettings;
  bucket?: { id: string; name: string; error?: string };
  queue: QueueItem[];
  migration?: OutputsMigration;
}

const INDEX_DIR = "output-index";
const QUEUE_FILE = "outputs-queue.json";
const MIGRATION_FILE = "outputs-migration.json";

export class OutputsStorage {
  private readonly now: () => number;
  private readonly indexCache = new Map<string, { mtimeMs: number; index: OutputIndex }>();
  /** Every move goes through this chain: one upload at a time (memory, bandwidth). */
  private chain: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private queueOps: Promise<unknown> = Promise.resolve();
  private migration: OutputsMigration | undefined;
  private cancelMigration = false;

  constructor(private readonly deps: OutputsStorageDeps) {
    this.now = deps.now ?? Date.now;
  }

  // ── Paths ───────────────────────────────────────────────────────────

  outputRoot(): string { return join(this.deps.polpoDir(), "output"); }
  private indexDir(): string { return join(this.deps.polpoDir(), INDEX_DIR); }
  private indexFile(top: string): string { return join(this.indexDir(), `${top}.json`); }

  /** "<top>/<rel>" of a path inside the output directory, or undefined. */
  relOf(absPath: string): { top: string; rel: string } | undefined {
    const r = relative(this.outputRoot(), resolve(absPath));
    if (!r || r.startsWith("..") || isAbsolute(r)) return undefined;
    const parts = r.split(sep).filter(Boolean);
    if (parts.length < 2 || parts.some((p) => p === "." || p === "..")) return undefined;
    return { top: parts[0]!, rel: parts.slice(1).join("/") };
  }

  // ── Index ───────────────────────────────────────────────────────────

  private async readIndex(top: string): Promise<OutputIndex> {
    const file = this.indexFile(top);
    const info = await stat(file).catch(() => null);
    if (!info) return { version: 1, files: {} };
    const cached = this.indexCache.get(top);
    if (cached && cached.mtimeMs === info.mtimeMs) return cached.index;
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as OutputIndex;
      const index: OutputIndex = { version: 1, files: parsed?.files && typeof parsed.files === "object" ? parsed.files : {} };
      this.indexCache.set(top, { mtimeMs: info.mtimeMs, index });
      return index;
    } catch {
      return { version: 1, files: {} };
    }
  }

  private async writeIndex(top: string, index: OutputIndex): Promise<void> {
    await mkdir(this.indexDir(), { recursive: true });
    const file = this.indexFile(top);
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(index, null, 1));
    await rename(tmp, file);
    this.indexCache.delete(top);
  }

  /** Where an output file that is no longer on disk lives, or null (not an output, or never moved). */
  async locate(absPath: string): Promise<LocatedOutput | null> {
    const where = this.relOf(absPath);
    if (!where) return null;
    const entry = (await this.readIndex(where.top)).files[where.rel];
    return entry ? { ...entry, path: resolve(absPath) } : null;
  }

  /** The moved files and folders directly inside a folder of the output directory (for listings). */
  async listMoved(absDir: string): Promise<Array<{ name: string; type: "file" | "directory"; size?: number; movedAt?: string }>> {
    const r = relative(this.outputRoot(), resolve(absDir));
    if (r.startsWith("..") || isAbsolute(r)) return [];
    const parts = r ? r.split(sep).filter(Boolean) : [];
    if (parts.length === 0) return []; // the top folders themselves stay on disk
    const index = await this.readIndex(parts[0]!);
    const prefix = parts.slice(1).join("/");
    const out = new Map<string, { name: string; type: "file" | "directory"; size?: number; movedAt?: string }>();
    for (const [rel, entry] of Object.entries(index.files)) {
      if (prefix && !rel.startsWith(`${prefix}/`)) continue;
      const rest = prefix ? rel.slice(prefix.length + 1) : rel;
      const [name, ...more] = rest.split("/");
      if (!name) continue;
      if (more.length) { if (!out.has(name)) out.set(name, { name, type: "directory" }); }
      else out.set(name, { name, type: "file", size: entry.size, movedAt: entry.movedAt });
    }
    return [...out.values()];
  }

  /** Is this folder (inside the output directory) only in the bucket now? */
  async isMovedDir(absDir: string): Promise<boolean> {
    return (await this.listMoved(absDir)).length > 0;
  }

  /** A moved file's content (optionally a byte range, end inclusive). */
  async open(file: LocatedOutput, range?: { start: number; end: number }): Promise<{ body: Readable; size: number }> {
    const bucket = await this.deps.bucket(file.bucket);
    const object = await bucket.client.get(file.key, range);
    return { body: object.body, size: object.size };
  }

  /** A short-lived signed GET URL of a moved file. */
  async signedUrl(file: LocatedOutput, expiresSeconds = 300): Promise<string> {
    const bucket = await this.deps.bucket(file.bucket);
    return bucket.client.presignGet(file.key, expiresSeconds);
  }

  // ── Moving ──────────────────────────────────────────────────────────

  /** Run `fn` after every move started before it (one at a time). */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Every file under a folder (recursive, symlinks ignored). */
  private async walk(dir: string): Promise<Array<{ path: string; size: number }>> {
    const out: Array<{ path: string; size: number }> = [];
    const visit = async (d: string, depth: number) => {
      if (depth > 32) return;
      const entries = await readdir(d, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        const full = join(d, e.name);
        if (e.isDirectory()) await visit(full, depth + 1);
        else if (e.isFile()) {
          const s = await stat(full).catch(() => null);
          if (s) out.push({ path: full, size: s.size });
        }
      }
    };
    await visit(dir, 0);
    return out;
  }

  /** The bucket the settings name, or an error message. */
  private async target(): Promise<{ settings: OutputsSettings & { bucket: string }; bucket: OutputBucket }> {
    const settings = this.deps.settings();
    if (!outputsInBucket(settings)) throw new Error('Task outputs are kept on this server: set settings.outputs.storage to "bucket" and choose a bucket first');
    return { settings, bucket: await this.deps.bucket(settings.bucket) };
  }

  /**
   * Move one file to the bucket: stream, verify, index, then remove the local copy. Throws when the
   * upload or the verification fails (the local file stays).
   */
  private async moveFile(absPath: string, target: { settings: OutputsSettings; bucket: OutputBucket }): Promise<"moved" | { skipped: string }> {
    const where = this.relOf(absPath);
    if (!where) return { skipped: "not inside the output directory" };
    const before = await stat(absPath);
    if (!before.isFile()) return { skipped: "not a file" };
    if (before.size > OUTPUT_MAX_OBJECT_BYTES) return { skipped: "larger than 5 GB: kept on this server" };
    const instance = target.settings.instance ?? this.deps.instance();
    const key = `${target.bucket.root}${outputObjectKey(target.settings, instance, `${where.top}/${where.rel}`)}`;

    const md5 = createHash("md5");
    const hashing = new Transform({ transform(chunk, _enc, cb) { md5.update(chunk as Buffer); cb(null, chunk); } });
    const source = createReadStream(absPath);
    source.on("error", (err) => hashing.destroy(err));
    const put = await target.bucket.client.put(key, { stream: source.pipe(hashing), length: before.size }, contentTypeOf(absPath));
    const digest = md5.digest("hex");

    // verified: the object is there with the same size, and the same MD5 when the ETag is one
    const head = await target.bucket.client.head(key);
    if (!head) throw new Error(`the object ${key} is not in the bucket after the upload`);
    if (head.size !== before.size) throw new Error(`the object ${key} has ${head.size} bytes, the file ${before.size}`);
    const etag = (head.etag ?? put.etag ?? "").toLowerCase();
    if (/^[0-9a-f]{32}$/.test(etag) && etag !== digest) throw new Error(`the object ${key} does not match the file (MD5 ${etag} ≠ ${digest})`);

    // changed while it was uploading (an agent still writing): it stays, moved another time
    const after = await stat(absPath).catch(() => null);
    if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return { skipped: "changed during the upload: kept, moved later" };

    const index = await this.readIndex(where.top);
    index.files[where.rel] = { bucket: target.bucket.id, key, size: before.size, md5: digest, movedAt: new Date(this.now()).toISOString() };
    await this.writeIndex(where.top, index);
    await unlink(absPath);
    return "moved";
  }

  /** Move every file of an output folder (a task's) to the bucket. */
  async moveDir(top: string, opts: { onFile?: (path: string, size: number, outcome: "moved" | "skipped" | "failed") => void; shouldStop?: () => boolean } = {}): Promise<MoveResult> {
    if (!top || top.includes("/") || top.includes(sep) || top === "." || top === "..") throw new Error(`Invalid output folder "${top}"`);
    return this.serialize(async () => {
      const target = await this.target();
      const result: MoveResult = { moved: 0, movedBytes: 0, skipped: [], failed: [] };
      const moved = new Map<string, OutcomeStorageLocation>();
      for (const file of await this.walk(join(this.outputRoot(), top))) {
        if (opts.shouldStop?.()) break;
        try {
          const outcome = await this.moveFile(file.path, target);
          if (outcome === "moved") {
            result.moved++;
            result.movedBytes += file.size;
            const entry = await this.locate(file.path);
            if (entry) moved.set(resolve(file.path), { kind: "bucket", bucket: entry.bucket, key: entry.key, movedAt: entry.movedAt });
            opts.onFile?.(file.path, file.size, "moved");
          } else {
            result.skipped.push({ path: file.path, reason: outcome.skipped });
            opts.onFile?.(file.path, file.size, "skipped");
          }
        } catch (err) {
          result.failed.push({ path: file.path, error: err instanceof Error ? err.message : String(err) });
          opts.onFile?.(file.path, file.size, "failed");
        }
      }
      if (moved.size) await this.recordOutcomes(top, moved);
      return result;
    });
  }

  /** The task's outcomes say where their moved files are (best effort). */
  private async recordOutcomes(top: string, moved: Map<string, OutcomeStorageLocation>): Promise<void> {
    const tasks = this.deps.tasks;
    if (!tasks?.updateOutcomes) return;
    try {
      const task = await tasks.get(top);
      if (!task?.outcomes?.length) return;
      let changed = false;
      const outcomes = task.outcomes.map((o) => {
        const location = o.path ? moved.get(resolve(o.path)) : undefined;
        if (!location) return o;
        changed = true;
        return { ...o, storage: location };
      });
      if (changed) await tasks.updateOutcomes(top, outcomes);
    } catch (err) {
      this.deps.log?.("warn", `[outputs] could not record the bucket location on task ${top}'s outcomes: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── Automatic moves (bucket mode) ───────────────────────────────────

  private queueFile(): string { return join(this.deps.polpoDir(), QUEUE_FILE); }

  async queue(): Promise<QueueItem[]> {
    try {
      const parsed = JSON.parse(await readFile(this.queueFile(), "utf8")) as { items?: QueueItem[] };
      return Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
      return [];
    }
  }

  private async saveQueue(items: QueueItem[]): Promise<void> {
    await mkdir(this.deps.polpoDir(), { recursive: true });
    const tmp = `${this.queueFile()}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ items }, null, 1));
    await rename(tmp, this.queueFile());
  }

  /** A task finished: its outputs move after keepLocalMinutes (bucket mode only; a no-op otherwise). */
  async enqueue(taskId: string): Promise<boolean> {
    const settings = this.deps.settings();
    if (!outputsInBucket(settings) || !taskId || taskId.includes("/") || taskId.includes(sep)) return false;
    const keepMs = (settings.keepLocalMinutes ?? DEFAULT_OUTPUTS_KEEP_LOCAL_MINUTES) * 60_000;
    await this.withQueue(async () => {
      const items = (await this.queue()).filter((i) => i.top !== taskId);
      const now = this.now();
      items.push({ top: taskId, enqueuedAt: new Date(now).toISOString(), readyAt: new Date(now + keepMs).toISOString(), attempts: 0 });
      await this.saveQueue(items);
    });
    return true;
  }

  /** Work through the queue once: the items that are due. */
  async tick(): Promise<void> {
    if (this.ticking || !outputsInBucket(this.deps.settings())) return;
    this.ticking = true;
    try {
      const now = this.now();
      for (const item of await this.queue()) {
        if (Date.parse(item.readyAt) > now) continue;
        await this.process(item);
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Retry every queued folder now (failed ones included). */
  async retryNow(): Promise<void> {
    await this.withQueue(async () => {
      const now = new Date(this.now()).toISOString();
      await this.saveQueue((await this.queue()).map((i) => (i.attempts > 0 ? { ...i, readyAt: now } : i)));
    });
    await this.tick();
  }

  /** Queue file changes one at a time (a task finishing while the mover updates it). */
  private withQueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queueOps.then(fn, fn);
    this.queueOps = run.catch(() => undefined);
    return run;
  }

  private update(top: string, change: (item: QueueItem) => QueueItem | undefined): Promise<void> {
    return this.withQueue(async () => {
      const next: QueueItem[] = [];
      for (const item of await this.queue()) {
        if (item.top !== top) { next.push(item); continue; }
        const changed = change(item);
        if (changed) next.push(changed);
      }
      await this.saveQueue(next);
    });
  }

  private async process(item: QueueItem): Promise<void> {
    const tasks = this.deps.tasks;
    if (tasks) {
      const task = await tasks.get(item.top).catch(() => undefined);
      // running again (retry, continue): moved when it finishes next
      if (task && !isTerminalTaskStatus(task.status)) { await this.update(item.top, () => undefined); return; }
      // the tasks reading its outputs are not finished yet: later
      if (task) {
        const dependents = (await tasks.all().catch(() => [] as Task[])).filter((t) => t.dependsOn?.includes(task.id) && !isTerminalTaskStatus(t.status));
        if (dependents.length) {
          await this.update(item.top, (i) => ({ ...i, readyAt: new Date(this.now() + DEPENDENTS_WAIT_MS).toISOString() }));
          return;
        }
      }
    }
    let result: MoveResult;
    try {
      result = await this.moveDir(item.top);
    } catch (err) {
      result = { moved: 0, movedBytes: 0, skipped: [], failed: [{ path: join(this.outputRoot(), item.top), error: err instanceof Error ? err.message : String(err) }] };
    }
    if (!result.failed.length) {
      if (result.moved) this.deps.log?.("info", `[outputs] task ${item.top}: ${result.moved} file(s), ${formatBytes(result.movedBytes)} moved to the bucket`);
      // files that changed meanwhile: one more pass later
      const changing = result.skipped.some((s) => s.reason.startsWith("changed"));
      await this.update(item.top, (i) => (changing ? { ...i, readyAt: new Date(this.now() + DEPENDENTS_WAIT_MS).toISOString() } : undefined));
      return;
    }
    const attempts = item.attempts + 1;
    const backoff = Math.min(2 ** attempts * 60_000, MAX_BACKOFF_MS);
    const error = result.failed[0]!.error;
    this.deps.log?.("warn", `[outputs] task ${item.top}: ${result.failed.length} file(s) could not be moved to the bucket (kept on this server, retry in ${Math.round(backoff / 60_000)} min): ${error}`);
    await this.update(item.top, (i) => ({ ...i, attempts, lastError: error, readyAt: new Date(this.now() + backoff).toISOString() }));
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch((err) => this.deps.log?.("warn", `[outputs] ${err instanceof Error ? err.message : String(err)}`)); }, TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  // ── Migration of existing outputs (explicit) ────────────────────────

  /** Is an output folder in use (a task that is not finished)? */
  private async inUse(top: string): Promise<boolean> {
    const task = await this.deps.tasks?.get(top).catch(() => undefined);
    return !!task && !isTerminalTaskStatus(task.status);
  }

  /** The dry run: what is on disk (movable and in use) and what is already in a bucket. */
  async scan(): Promise<OutputsScan> {
    const settings = this.deps.settings();
    const out: OutputsScan = {
      storage: outputsInBucket(settings) ? "bucket" : "local",
      local: { dirs: 0, files: 0, bytes: 0 }, inUse: { dirs: 0, files: 0, bytes: 0 }, inBucket: { files: 0, bytes: 0 },
    };
    if (outputsInBucket(settings)) {
      try { const b = await this.deps.bucket(settings.bucket); out.bucket = { id: b.id, name: b.name }; } catch { /* reported by status */ }
    }
    const tops = await readdir(this.outputRoot(), { withFileTypes: true }).catch(() => []);
    for (const top of tops) {
      if (!top.isDirectory()) continue;
      const files = await this.walk(join(this.outputRoot(), top.name));
      if (!files.length) continue;
      const bucket = (await this.inUse(top.name)) ? out.inUse : out.local;
      bucket.dirs++;
      bucket.files += files.length;
      bucket.bytes += files.reduce((n, f) => n + f.size, 0);
    }
    const indexes = await readdir(this.indexDir()).catch(() => [] as string[]);
    for (const name of indexes) {
      if (!name.endsWith(".json")) continue;
      for (const entry of Object.values((await this.readIndex(name.slice(0, -5))).files)) {
        out.inBucket.files++;
        out.inBucket.bytes += entry.size;
      }
    }
    return out;
  }

  private migrationFile(): string { return join(this.deps.polpoDir(), MIGRATION_FILE); }

  /** The current or latest migration. */
  async migrationStatus(): Promise<OutputsMigration | undefined> {
    if (this.migration) return this.migration;
    try { return JSON.parse(await readFile(this.migrationFile(), "utf8")) as OutputsMigration; } catch { return undefined; }
  }

  private async saveMigration(): Promise<void> {
    if (!this.migration) return;
    await writeFile(this.migrationFile(), JSON.stringify(this.migration, null, 1)).catch(() => undefined);
  }

  /**
   * Move every existing output (folders of finished or unknown tasks) to the bucket, in the
   * background. Idempotent and resumable: moved files are no longer on disk, so a new run moves
   * what is left. Returns the job (poll migrationStatus for its progress).
   */
  async startMigration(): Promise<OutputsMigration> {
    if (this.migration?.state === "running") return this.migration;
    const { bucket } = await this.target();
    const scan = await this.scan();
    this.cancelMigration = false;
    const job: OutputsMigration = {
      id: `mig-${this.now().toString(36)}`, state: "running", bucket: { id: bucket.id, name: bucket.name },
      startedAt: new Date(this.now()).toISOString(), totalFiles: scan.local.files, totalBytes: scan.local.bytes,
      movedFiles: 0, movedBytes: 0, skippedFiles: 0, failedFiles: 0, errors: [],
    };
    this.migration = job;
    await this.saveMigration();
    void this.runMigration(job);
    return job;
  }

  cancel(): boolean {
    if (this.migration?.state !== "running") return false;
    this.cancelMigration = true;
    return true;
  }

  private async runMigration(job: OutputsMigration): Promise<void> {
    let lastSave = 0;
    try {
      const tops = (await readdir(this.outputRoot(), { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory()).map((d) => d.name).sort();
      for (const top of tops) {
        if (this.cancelMigration) break;
        if (await this.inUse(top)) continue;
        job.current = top;
        const result = await this.moveDir(top, {
          shouldStop: () => this.cancelMigration,
          onFile: (_path, size, outcome) => {
            if (outcome === "moved") { job.movedFiles++; job.movedBytes += size; }
            else if (outcome === "skipped") job.skippedFiles++;
            else job.failedFiles++;
            if (this.now() - lastSave > 2000) { lastSave = this.now(); void this.saveMigration(); }
          },
        });
        for (const f of result.failed) job.errors = [...job.errors, { path: f.path, error: f.error }].slice(-20);
      }
      job.state = this.cancelMigration ? "cancelled" : "done";
    } catch (err) {
      job.state = "failed";
      job.error = err instanceof Error ? err.message : String(err);
    }
    job.current = undefined;
    job.finishedAt = new Date(this.now()).toISOString();
    this.deps.log?.(job.state === "done" && !job.failedFiles ? "info" : "warn",
      `[outputs] migration ${job.state}: ${job.movedFiles} file(s), ${formatBytes(job.movedBytes)} moved${job.failedFiles ? `, ${job.failedFiles} failed (kept on this server)` : ""}${job.error ? `: ${job.error}` : ""}`);
    await this.saveMigration();
  }

  /** Wait for the running migration (tests). */
  async idle(): Promise<void> {
    while (this.migration?.state === "running") await new Promise((r) => setTimeout(r, 10));
    await this.chain;
  }

  // ── Status ──────────────────────────────────────────────────────────

  async status(): Promise<OutputsStatus> {
    const settings = this.deps.settings();
    const status: OutputsStatus = { storage: outputsInBucket(settings) ? "bucket" : "local", ...(settings ? { settings } : {}), queue: await this.queue() };
    if (settings?.bucket) {
      try {
        const b = await this.deps.bucket(settings.bucket);
        status.bucket = { id: b.id, name: b.name };
      } catch (err) {
        status.bucket = { id: settings.bucket, name: settings.bucket, error: err instanceof Error ? err.message : String(err) };
      }
    }
    const migration = await this.migrationStatus();
    if (migration) status.migration = migration;
    return status;
  }
}

const CONTENT_TYPES: Record<string, string> = {
  ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".csv": "text/csv; charset=utf-8",
  ".json": "application/json", ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".xml": "application/xml",
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4",
  ".webm": "video/webm", ".mov": "video/quicktime", ".zip": "application/zip",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function contentTypeOf(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

// ── Per-project instances ────────────────────────────────────────────

const services = new Map<string, OutputsStorage>();

/** The project's outputs storage (created on first use with these deps; later calls reuse it). */
export function outputsStorageFor(polpoDir: string, deps: () => OutputsStorageDeps): OutputsStorage {
  let service = services.get(polpoDir);
  if (!service) {
    service = new OutputsStorage(deps());
    services.set(polpoDir, service);
  }
  return service;
}

/** Forget the instances (tests). */
export function resetOutputsStorage(): void {
  for (const s of services.values()) s.stop();
  services.clear();
}

