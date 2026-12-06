/**
 * Task outputs on a bucket (settings.outputs and the outputs cascade): the mover, the index of
 * moved files, the restore before runs, the retry queue and the explicit migration.
 *
 * Principle: the server always knows where a task's files are (disk, or the bucket through the
 * index) and makes them available wherever they are needed.
 *
 * Layout on this server (unchanged): `<polpoDir>/output/<top>/…` where <top> is a task id (or
 * "chat", an external worker's task…). When a file is moved:
 *   1. it is streamed to the bucket (never read whole into memory) at
 *      `<entry prefix><settings prefix>/<instance>/<top>/<rel>` — unless the index already has it
 *      with the same MD5 (a file restored for a run and left unchanged): then nothing is uploaded;
 *   2. the object is verified (HEAD: same size, and the MD5 ETag when the store gives one);
 *   3. the location is written to the index `<polpoDir>/output-index/<top>.json` (before anything
 *      is deleted: a file is never without a copy that readers can find);
 *   4. the local file is removed (unless it changed meanwhile: then it stays and is moved later).
 *
 * When: a task that finishes (done, failed, cancelled) is queued when its effective storage (the
 * cascade instance → agent → mission → task, decided again at move time) is "bucket"; it moves at
 * the next pass (about a minute; settings.outputs.keepLocalMinutes adds an optional delay).
 *
 * Before every run of a task (first run, retry, continuation, fix: every spawn), its inputs are
 * restored from the bucket to their original paths: its own previous outputs, the outputs of the
 * tasks it depends on, and the registered outcome files of the other tasks of its mission (what
 * task_result shows it). They are held while the run lasts, then queued again (unchanged files are
 * not uploaded again). Restoring does not depend on the current setting: whatever is in the index
 * is restored.
 *
 * Readers keep using the original path: the files API asks `locate()` when the file is not on disk
 * and streams the object (or redirects to a short-lived signed URL). A failure (bucket unreachable,
 * keys wrong…) keeps the files on disk and is retried with a backoff; it is logged. Existing
 * outputs move only through the explicit migration (dry run first).
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DEFAULT_OUTPUTS_KEEP_LOCAL_MINUTES, isTerminalTaskStatus, outputObjectKey, outputsInBucket, resolveDependencies, resolveOutputStorage, taskReadScope,
  type AgentConfig, type Mission, type OutcomeStorageLocation, type OutputsSettings, type ResolvedOutputStorage, type Task, type TaskOutcome,
} from "@polpo-ai/core";

/** The largest object a single PUT may write. */
export const OUTPUT_MAX_OBJECT_BYTES = 5 * 1024 * 1024 * 1024;
/** How often the mover looks at its queue. */
const TICK_MS = 60_000;
/** A folder held by a running run, or a file that changed during its upload: look again in this long. */
const HELD_WAIT_MS = 60_000;
/** Retry backoff after a failure: 2, 4, 8… minutes, at most 6 hours. */
const MAX_BACKOFF_MS = 6 * 3600_000;

/** What the mover needs of a bucket client (S3Client implements it). */
export interface OutputObjectClient {
  put(key: string, body: { stream: Readable; length: number }, contentType?: string): Promise<{ etag?: string }>;
  head(key: string): Promise<{ size: number; etag?: string } | null>;
  get(key: string, range?: { start: number; end: number }): Promise<{ body: Readable; size: number; totalSize?: number }>;
  delete(key: string): Promise<void>;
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
    /** Set a task's updatedAt back (the repair of tasks the migration of 06/12 marked as just updated). */
    setUpdatedAt?(id: string, updatedAt: string): Promise<unknown>;
  };
  /** The mission and agent levels of the cascade. */
  missions?: { get(id: string): Promise<Mission | undefined> };
  agents?: { get(name: string): Promise<AgentConfig | undefined> };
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
  /** Not before (the optional keepLocalMinutes delay, a held folder, or the next retry). */
  readyAt: string;
  attempts: number;
  lastError?: string;
  /** Files restored for a run: they go back to the bucket whatever the folder's setting now. */
  restored?: boolean;
}

export interface MoveResult {
  moved: number;
  movedBytes: number;
  /** Of `moved`: already in the bucket with the same MD5 (a restored file left unchanged), not uploaded again. */
  reused: number;
  /** Files that stay on disk on purpose (too large, changed while uploading). */
  skipped: Array<{ path: string; reason: string }>;
  failed: Array<{ path: string; error: string }>;
}

export interface RestoreResult {
  restored: number;
  restoredBytes: number;
  /** Output folders whose files were made available for the run. */
  tops: string[];
  failed: Array<{ path: string; error: string }>;
}

export interface OutputsScan {
  storage: "local" | "bucket";
  bucket?: { id: string; name: string };
  /** On disk, movable now. */
  local: { dirs: number; files: number; bytes: number };
  /** On disk, in folders of tasks still running (not moved). */
  inUse: { dirs: number; files: number; bytes: number };
  /** On disk, in folders whose effective storage is "local" (moved only by a migration with all: true). */
  keptLocal: { dirs: number; files: number; bytes: number };
  /** Already in a bucket (index). */
  inBucket: { files: number; bytes: number };
}

export type MigrationState = "running" | "done" | "failed" | "cancelled";

export interface OutputsMigration {
  id: string;
  state: MigrationState;
  bucket: { id: string; name: string };
  /** true: every finished folder, whatever its effective storage; false: only those whose storage is "bucket". */
  all: boolean;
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
  /** The instance level of the cascade. */
  storage: "local" | "bucket";
  settings?: OutputsSettings;
  bucket?: { id: string; name: string; error?: string };
  queue: QueueItem[];
  /** Runs holding restored files (task id → output folders). */
  held: Array<{ taskId: string; tops: string[] }>;
  migration?: OutputsMigration;
}

/** Thrown for a moved file the files API cannot rename or move (it is only in the bucket). */
export class MovedOutputError extends Error {
  readonly status = 409;
}

const INDEX_DIR = "output-index";
const QUEUE_FILE = "outputs-queue.json";
const MIGRATION_FILE = "outputs-migration.json";

const zeroCounts = () => ({ dirs: 0, files: 0, bytes: 0 });

export class OutputsStorage {
  private readonly now: () => number;
  private readonly indexCache = new Map<string, { mtimeMs: number; index: OutputIndex }>();
  /** Every move goes through this chain: one upload at a time (memory, bandwidth). */
  private chain: Promise<unknown> = Promise.resolve();
  /** Index changes one folder at a time. */
  private indexOps = new Map<string, Promise<unknown>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private queueOps: Promise<unknown> = Promise.resolve();
  private migration: OutputsMigration | undefined;
  private cancelMigration = false;
  /** Runs holding restored folders: task id → folders. */
  private readonly held = new Map<string, Set<string>>();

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

  private validTop(top: string): boolean {
    return !!top && !top.includes("/") && !top.includes(sep) && top !== "." && top !== "..";
  }

  // ── The cascade ─────────────────────────────────────────────────────

  /** Where a task's outputs go (instance → agent → mission → task) and which level decided. */
  async effectiveFor(task: Pick<Task, "assignTo" | "missionId" | "outputStorage">): Promise<ResolvedOutputStorage> {
    const [agent, mission] = await Promise.all([
      task.assignTo ? this.deps.agents?.get(task.assignTo).catch(() => undefined) : undefined,
      task.missionId ? this.deps.missions?.get(task.missionId).catch(() => undefined) : undefined,
    ]);
    return resolveOutputStorage({ instance: this.deps.settings(), agent: agent?.outputStorage, mission: mission?.outputStorage, task: task.outputStorage });
  }

  /** An output folder's storage: its task's, or the instance's for a folder that is no task (chat, deleted tasks). */
  private async effectiveForTop(top: string): Promise<ResolvedOutputStorage> {
    const task = await this.deps.tasks?.get(top).catch(() => undefined);
    return task ? this.effectiveFor(task) : resolveOutputStorage({ instance: this.deps.settings() });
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

  /** Change a folder's index (one change at a time per folder). */
  private changeIndex(top: string, change: (index: OutputIndex) => void): Promise<void> {
    const previous = this.indexOps.get(top) ?? Promise.resolve();
    const run = previous.then(async () => {
      const current = await this.readIndex(top);
      const index: OutputIndex = { version: 1, files: { ...current.files } };
      change(index);
      await mkdir(this.indexDir(), { recursive: true });
      const file = this.indexFile(top);
      if (Object.keys(index.files).length === 0) {
        await rm(file, { force: true });
      } else {
        const tmp = `${file}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(index, null, 1));
        await rename(tmp, file);
      }
      this.indexCache.delete(top);
    });
    this.indexOps.set(top, run.catch(() => undefined));
    return run;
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

  /**
   * The files API deletes, renames or moves a path: the index entries at or under it are dropped
   * and their objects deleted first, so the index never points at a file that is not that path's
   * any more. Throws (and changes nothing) when an object cannot be deleted. Returns how many.
   */
  async forget(absPath: string): Promise<number> {
    const abs = resolve(absPath);
    const r = relative(this.outputRoot(), abs);
    if (r.startsWith("..") || isAbsolute(r)) return 0;
    const parts = r ? r.split(sep).filter(Boolean) : [];
    const tops = parts.length ? [parts[0]!] : (await readdir(this.indexDir()).catch(() => [] as string[])).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5));
    let count = 0;
    for (const top of tops) {
      const prefix = parts.slice(1).join("/");
      const index = await this.readIndex(top);
      const hits = Object.entries(index.files).filter(([rel]) => !prefix || rel === prefix || rel.startsWith(`${prefix}/`));
      if (!hits.length) continue;
      for (const [, entry] of hits) await (await this.deps.bucket(entry.bucket)).client.delete(entry.key);
      await this.changeIndex(top, (i) => { for (const [rel] of hits) delete i.files[rel]; });
      count += hits.length;
    }
    return count;
  }

  /** Refuse to rename or move a path whose files are only in the bucket (MovedOutputError). */
  async assertRenamable(absPath: string): Promise<void> {
    const file = await this.locate(absPath);
    if (file) throw new MovedOutputError(`${absPath} is in the bucket (task outputs), not on this server: it cannot be renamed or moved. Download it, or delete it.`);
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
        else if (e.isFile() && !e.name.endsWith(".polpo-restore")) {
          const s = await stat(full).catch(() => null);
          if (s) out.push({ path: full, size: s.size });
        }
      }
    };
    await visit(dir, 0);
    return out;
  }

  /** The instance's bucket (settings.outputs.bucket), whatever the instance level says. */
  private async target(): Promise<{ settings: OutputsSettings & { bucket: string }; bucket: OutputBucket }> {
    const settings = this.deps.settings();
    if (!settings?.bucket) throw new Error("No bucket for task outputs: choose one in settings.outputs.bucket (Settings → Outputs) first");
    return { settings: settings as OutputsSettings & { bucket: string }, bucket: await this.deps.bucket(settings.bucket) };
  }

  private async md5Of(absPath: string): Promise<string> {
    const md5 = createHash("md5");
    for await (const chunk of createReadStream(absPath)) md5.update(chunk as Buffer);
    return md5.digest("hex");
  }

  /** The object is there with this size, and this MD5 when its ETag is one. */
  private async verify(client: OutputObjectClient, key: string, size: number, md5: string, putEtag?: string): Promise<void> {
    const head = await client.head(key);
    if (!head) throw new Error(`the object ${key} is not in the bucket`);
    if (head.size !== size) throw new Error(`the object ${key} has ${head.size} bytes, the file ${size}`);
    const etag = (head.etag ?? putEtag ?? "").toLowerCase();
    if (/^[0-9a-f]{32}$/.test(etag) && etag !== md5) throw new Error(`the object ${key} does not match the file (MD5 ${etag} ≠ ${md5})`);
  }

  /**
   * Move one file to the bucket: stream (or reuse the indexed object when the MD5 is the same),
   * verify, index, then remove the local copy. Throws when the upload or the verification fails
   * (the local file stays).
   */
  private async moveFile(absPath: string, target: { settings: OutputsSettings; bucket: OutputBucket }): Promise<"moved" | "reused" | { skipped: string }> {
    const where = this.relOf(absPath);
    if (!where) return { skipped: "not inside the output directory" };
    const before = await stat(absPath);
    if (!before.isFile()) return { skipped: "not a file" };
    if (before.size > OUTPUT_MAX_OBJECT_BYTES) return { skipped: "larger than 5 GB: kept on this server" };

    // restored for a run and left unchanged: the object is already there, nothing to upload
    const known = (await this.readIndex(where.top)).files[where.rel];
    let entry: IndexedOutput | undefined;
    let outcome: "moved" | "reused" = "moved";
    if (known?.md5 && known.size === before.size) {
      const md5 = await this.md5Of(absPath);
      if (md5 === known.md5) {
        const bucket = known.bucket === target.bucket.id ? target.bucket : await this.deps.bucket(known.bucket);
        await this.verify(bucket.client, known.key, before.size, md5);
        entry = known;
        outcome = "reused";
      }
    }
    if (!entry) {
      const instance = target.settings.instance ?? this.deps.instance();
      const key = `${target.bucket.root}${outputObjectKey(target.settings, instance, `${where.top}/${where.rel}`)}`;
      const md5 = createHash("md5");
      const hashing = new Transform({ transform(chunk, _enc, cb) { md5.update(chunk as Buffer); cb(null, chunk); } });
      const source = createReadStream(absPath);
      source.on("error", (err) => hashing.destroy(err));
      const put = await target.bucket.client.put(key, { stream: source.pipe(hashing), length: before.size }, contentTypeOf(absPath));
      const digest = md5.digest("hex");
      await this.verify(target.bucket.client, key, before.size, digest, put.etag);
      entry = { bucket: target.bucket.id, key, size: before.size, md5: digest, movedAt: new Date(this.now()).toISOString() };
    }

    // changed while it was uploading (an agent still writing): it stays, moved another time
    const after = await stat(absPath).catch(() => null);
    if (!after || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return { skipped: "changed during the upload: kept, moved later" };

    if (outcome === "moved") {
      const fresh = entry;
      await this.changeIndex(where.top, (index) => { index.files[where.rel] = fresh; });
    }
    await unlink(absPath);
    return outcome;
  }

  /** Move the files of an output folder (a task's) to the bucket: all of them, or only those the index knows (restored ones). */
  async moveDir(top: string, opts: { onlyIndexed?: boolean; onFile?: (path: string, size: number, outcome: "moved" | "skipped" | "failed") => void; shouldStop?: () => boolean } = {}): Promise<MoveResult> {
    if (!this.validTop(top)) throw new Error(`Invalid output folder "${top}"`);
    return this.serialize(async () => {
      const target = await this.target();
      const result: MoveResult = { moved: 0, movedBytes: 0, reused: 0, skipped: [], failed: [] };
      const moved = new Map<string, OutcomeStorageLocation>();
      const indexed = opts.onlyIndexed ? (await this.readIndex(top)).files : undefined;
      for (const file of await this.walk(join(this.outputRoot(), top))) {
        if (opts.shouldStop?.()) break;
        if (indexed && !indexed[this.relOf(file.path)?.rel ?? ""]) continue;
        try {
          const outcome = await this.moveFile(file.path, target);
          if (outcome === "moved" || outcome === "reused") {
            result.moved++;
            result.movedBytes += file.size;
            if (outcome === "reused") result.reused++;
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
        if (!location || (o.storage?.key === location.key && o.storage?.bucket === location.bucket)) return o;
        changed = true;
        return { ...o, storage: location };
      });
      if (changed) await tasks.updateOutcomes(top, outcomes);
    } catch (err) {
      this.deps.log?.("warn", `[outputs] could not record the bucket location on task ${top}'s outcomes: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── Restore before runs ─────────────────────────────────────────────

  /** Download a moved file to its original path (verified, through a temporary file). */
  private async restoreFile(absPath: string, entry: IndexedOutput): Promise<void> {
    const bucket = await this.deps.bucket(entry.bucket);
    const { body } = await bucket.client.get(entry.key);
    await mkdir(dirname(absPath), { recursive: true });
    const tmp = `${absPath}.${process.pid}.polpo-restore`;
    const md5 = createHash("md5");
    let size = 0;
    const hashing = new Transform({ transform(chunk, _enc, cb) { md5.update(chunk as Buffer); size += (chunk as Buffer).length; cb(null, chunk); } });
    try {
      await pipeline(body, hashing, createWriteStream(tmp));
      const digest = md5.digest("hex");
      if (size !== entry.size) throw new Error(`got ${size} bytes of ${entry.key}, expected ${entry.size}`);
      if (entry.md5 && digest !== entry.md5) throw new Error(`${entry.key} does not match its index (MD5 ${digest} ≠ ${entry.md5})`);
      await rename(tmp, absPath);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  /** Restore an output folder's moved files (all, or only these relative paths) that are not on disk. */
  private async restoreTop(top: string, only: Set<string> | undefined, result: RestoreResult): Promise<boolean> {
    const index = await this.readIndex(top);
    let touched = false;
    for (const [rel, entry] of Object.entries(index.files)) {
      if (only && !only.has(rel)) continue;
      touched = true;
      const absPath = join(this.outputRoot(), top, ...rel.split("/"));
      if (await stat(absPath).catch(() => null)) continue;
      try {
        await this.restoreFile(absPath, entry);
        result.restored++;
        result.restoredBytes += entry.size;
      } catch (err) {
        result.failed.push({ path: absPath, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return touched;
  }

  /**
   * Before a run of a task (every spawn: first run, retry, continuation, fix): its inputs back on
   * disk at their original paths — its own previous outputs, the outputs of the tasks it depends
   * on, the registered outcome files of the other tasks of its mission. The folders are held (not
   * moved) until releaseRun(taskId). Whatever the current setting: the index decides.
   */
  /**
   * Repair: a finished task whose outcomes were rewritten by a move before the moves kept updatedAt
   * (06/12/2026) looks "just updated". Its updatedAt goes back to the end of its last run, only when
   * its current updatedAt is at or after the first move recorded for it. Dry run by default.
   */
  async repairUpdatedAt(opts: { dryRun?: boolean } = {}): Promise<{ checked: number; repaired: Array<{ id: string; from: string; to: string }> }> {
    const tasks = this.deps.tasks;
    const repaired: Array<{ id: string; from: string; to: string }> = [];
    const tops = (await readdir(this.indexDir()).catch(() => [] as string[])).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5));
    let checked = 0;
    for (const top of tops) {
      const task = await tasks?.get(top).catch(() => undefined);
      if (!task || !isTerminalTaskStatus(task.status)) continue;
      checked++;
      const moves = Object.values((await this.readIndex(top)).files).map((f) => f.movedAt).filter((x): x is string => !!x).sort();
      const firstMove = moves[0];
      if (!firstMove || task.updatedAt < firstMove) continue;
      const ends = (task.runs ?? []).map((r) => r.endedAt).filter((x): x is string => !!x).sort();
      const to = ends[ends.length - 1];
      if (!to || to >= task.updatedAt) continue;
      repaired.push({ id: top, from: task.updatedAt, to });
      if (opts.dryRun === false && tasks?.setUpdatedAt) await tasks.setUpdatedAt(top, to);
    }
    return { checked, repaired };
  }

  async restoreForRun(taskId: string): Promise<RestoreResult> {
    const result: RestoreResult = { restored: 0, restoredBytes: 0, tops: [], failed: [] };
    if (!this.validTop(taskId)) return result;
    const tasks = this.deps.tasks;
    const task = await tasks?.get(taskId).catch(() => undefined);
    const all = task && tasks ? await tasks.all().catch(() => [] as Task[]) : [];
    // whole folders: the task's own and its dependencies'; outcome files only: the rest of its mission
    const whole = new Set<string>([taskId, ...(task ? resolveDependencies(task, all).tasks.map((t) => t.id) : [])]);
    const partial = new Map<string, Set<string>>();
    for (const other of task ? taskReadScope(task, all) : []) {
      if (whole.has(other.id)) continue;
      const rels = new Set((other.outcomes ?? []).map((o) => (o.path ? this.relOf(o.path) : undefined)).filter((w) => w?.top === other.id).map((w) => w!.rel));
      if (rels.size) partial.set(other.id, rels);
    }
    const held = this.held.get(taskId) ?? new Set<string>();
    this.held.set(taskId, held);
    for (const top of whole) if (await this.restoreTop(top, undefined, result)) held.add(top);
    for (const [top, rels] of partial) if (await this.restoreTop(top, rels, result)) held.add(top);
    result.tops = [...held];
    if (result.restored) this.deps.log?.("info", `[outputs] task ${taskId}: ${result.restored} file(s), ${formatBytes(result.restoredBytes)} restored from the bucket for its run`);
    if (result.failed.length) this.deps.log?.("warn", `[outputs] task ${taskId}: ${result.failed.length} file(s) could not be restored from the bucket: ${result.failed[0]!.error}`);
    if (!held.size) this.held.delete(taskId);
    return result;
  }

  /** The run of a task ended: the folders restored for it go back to the queue (unchanged files are not uploaded again). */
  async releaseRun(taskId: string): Promise<void> {
    const tops = this.held.get(taskId);
    if (!tops) return;
    this.held.delete(taskId);
    for (const top of tops) {
      // its own folder: moved when the task finishes (queued by the transition)
      if (top === taskId) continue;
      await this.enqueueTop(top, { restored: true });
    }
  }

  private isHeld(top: string): boolean {
    for (const tops of this.held.values()) if (tops.has(top)) return true;
    return false;
  }

  // ── Automatic moves ─────────────────────────────────────────────────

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

  /** Queue file changes one at a time (a task finishing while the mover updates it). */
  private withQueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queueOps.then(fn, fn);
    this.queueOps = run.catch(() => undefined);
    return run;
  }

  private async enqueueTop(top: string, opts: { restored?: boolean } = {}): Promise<void> {
    const keepMs = (this.deps.settings()?.keepLocalMinutes ?? DEFAULT_OUTPUTS_KEEP_LOCAL_MINUTES) * 60_000;
    await this.withQueue(async () => {
      const items = await this.queue();
      const existing = items.find((i) => i.top === top);
      const now = this.now();
      const item: QueueItem = {
        top, enqueuedAt: new Date(now).toISOString(), readyAt: new Date(now + (opts.restored ? 0 : keepMs)).toISOString(), attempts: 0,
        ...(opts.restored || existing?.restored ? { restored: true } : {}),
      };
      await this.saveQueue([...items.filter((i) => i.top !== top), item]);
    });
  }

  /**
   * A task finished: queued when its effective storage (the cascade) is "bucket" (a no-op
   * otherwise). The decision is taken again when the files move.
   */
  async enqueue(taskId: string): Promise<boolean> {
    if (!this.validTop(taskId)) return false;
    if ((await this.effectiveForTop(taskId)).storage !== "bucket") return false;
    await this.enqueueTop(taskId);
    return true;
  }

  /** Work through the queue once: the items that are due. */
  async tick(): Promise<void> {
    if (this.ticking || !this.deps.settings()?.bucket) return;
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
    // a run is using these files (restored for it): after it ends
    if (this.isHeld(item.top)) {
      await this.update(item.top, (i) => ({ ...i, readyAt: new Date(this.now() + HELD_WAIT_MS).toISOString() }));
      return;
    }
    const task = await this.deps.tasks?.get(item.top).catch(() => undefined);
    // running again (retry, continue): moved when it finishes next
    if (task && !isTerminalTaskStatus(task.status)) { await this.update(item.top, () => undefined); return; }
    // the decision is taken now: the cascade as it is at move time
    const effective = task ? await this.effectiveFor(task) : await this.effectiveForTop(item.top);
    if (effective.storage !== "bucket" && !item.restored) { await this.update(item.top, () => undefined); return; }
    let result: MoveResult;
    try {
      // restored files go back whatever the setting; the rest of the folder only in bucket storage
      result = await this.moveDir(item.top, { onlyIndexed: effective.storage !== "bucket" });
    } catch (err) {
      result = { moved: 0, movedBytes: 0, reused: 0, skipped: [], failed: [{ path: join(this.outputRoot(), item.top), error: err instanceof Error ? err.message : String(err) }] };
    }
    if (!result.failed.length) {
      if (result.moved) {
        this.deps.log?.("info", `[outputs] task ${item.top}: ${result.moved} file(s), ${formatBytes(result.movedBytes)} moved to the bucket${result.reused ? ` (${result.reused} unchanged, not uploaded again)` : ""}`);
      }
      // files that changed meanwhile: one more pass later
      const changing = result.skipped.some((s) => s.reason.startsWith("changed"));
      await this.update(item.top, (i) => (changing ? { ...i, readyAt: new Date(this.now() + HELD_WAIT_MS).toISOString() } : undefined));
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

  /** How a folder takes part in a migration: in use (a running task), kept local (the cascade), or movable. */
  private async classify(top: string, all: boolean): Promise<"inUse" | "keptLocal" | "local"> {
    const task = await this.deps.tasks?.get(top).catch(() => undefined);
    if ((task && !isTerminalTaskStatus(task.status)) || this.isHeld(top)) return "inUse";
    if (all) return "local";
    const effective = task ? await this.effectiveFor(task) : resolveOutputStorage({ instance: this.deps.settings() });
    return effective.storage === "bucket" ? "local" : "keptLocal";
  }

  /**
   * The dry run: what is on disk (movable, in use, kept local by the cascade) and what is already
   * in a bucket. `all`: every finished folder counts as movable, whatever its effective storage.
   */
  async scan(opts: { all?: boolean } = {}): Promise<OutputsScan> {
    const settings = this.deps.settings();
    const out: OutputsScan = {
      storage: outputsInBucket(settings) ? "bucket" : "local",
      local: zeroCounts(), inUse: zeroCounts(), keptLocal: zeroCounts(), inBucket: { files: 0, bytes: 0 },
    };
    if (settings?.bucket) {
      try { const b = await this.deps.bucket(settings.bucket); out.bucket = { id: b.id, name: b.name }; } catch { /* reported by status */ }
    }
    const tops = await readdir(this.outputRoot(), { withFileTypes: true }).catch(() => []);
    for (const top of tops) {
      if (!top.isDirectory()) continue;
      const files = await this.walk(join(this.outputRoot(), top.name));
      if (!files.length) continue;
      const counts = out[await this.classify(top.name, !!opts.all)];
      counts.dirs++;
      counts.files += files.length;
      counts.bytes += files.reduce((n, f) => n + f.size, 0);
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
   * Move existing outputs to the instance's bucket, in the background: the finished folders whose
   * effective storage is "bucket" (the cascade), or every finished folder with `all`. Idempotent
   * and resumable: moved files are no longer on disk, so a new run moves what is left. Returns the
   * job (poll migrationStatus for its progress).
   */
  async startMigration(opts: { all?: boolean } = {}): Promise<OutputsMigration> {
    if (this.migration?.state === "running") return this.migration;
    const { bucket } = await this.target();
    const all = !!opts.all;
    const scan = await this.scan({ all });
    this.cancelMigration = false;
    const job: OutputsMigration = {
      id: `mig-${this.now().toString(36)}`, state: "running", bucket: { id: bucket.id, name: bucket.name }, all,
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
        if ((await this.classify(top, job.all)) !== "local") continue;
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
    const status: OutputsStatus = {
      storage: outputsInBucket(settings) ? "bucket" : "local", ...(settings ? { settings } : {}), queue: await this.queue(),
      held: [...this.held].map(([taskId, tops]) => ({ taskId, tops: [...tops] })),
    };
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
