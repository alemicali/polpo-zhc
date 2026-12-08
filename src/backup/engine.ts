/**
 * The backup engines: restic (files, and pg_dump in "dump" mode) and WAL-G (Postgres PITR), as
 * external binaries. POLPO_RESTIC_BIN / POLPO_WALG_BIN / POLPO_PG_DUMP_BIN name them, else
 * "restic" / "wal-g" / "pg_dump" on PATH.
 *
 * Credentials go to the child only through its environment (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
 * RESTIC_PASSWORD, PGPASSWORD…), never in its arguments: argv is visible to every user of the host
 * (ps). Output is scrubbed of the secrets before it is kept or shown.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import {
  backupEndpoint, backupResticRepository, backupWalgPrefix,
  type BackupKeepPolicy, type BackupSettings,
} from "@polpo-ai/core";

export type Env = Record<string, string | undefined>;

/** The keys a run needs (from the vault, or the POLPO_BACKUP_* environment variables). */
export interface BackupCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** restic's repository password: needed for files and dumps, not for WAL-G. */
  resticPassword?: string;
}

export const BINARY_ENV = { restic: "POLPO_RESTIC_BIN", walg: "POLPO_WALG_BIN", pgDump: "POLPO_PG_DUMP_BIN" } as const;
const BINARY_DEFAULT = { restic: "restic", walg: "wal-g", pgDump: "pg_dump" } as const;
export type BackupBinary = keyof typeof BINARY_ENV;

/** The binary to run: its environment variable, else its usual name on PATH. */
export function binaryFor(which: BackupBinary, env: Env = process.env): string {
  return env[BINARY_ENV[which]]?.trim() || BINARY_DEFAULT[which];
}

/** Where a binary is (an explicit path, or the first match on PATH); undefined: not installed. */
export function findBinary(bin: string, env: Env = process.env): string | undefined {
  const executable = (p: string) => {
    try {
      accessSync(p, constants.X_OK);
      return statSync(p).isFile();
    } catch { return false; }
  };
  if (bin.includes("/")) return executable(bin) ? bin : undefined;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, bin);
    if (executable(p)) return p;
  }
  return undefined;
}

/** The parts of a postgres:// URL, as libpq's environment variables (PGPASSWORD included: child env only). */
export function pgEnvFromUrl(databaseUrl: string): Record<string, string> {
  let u: URL;
  try { u = new URL(databaseUrl); } catch { throw new Error("DATABASE_URL is not a valid postgres:// URL"); }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") throw new Error("DATABASE_URL must start with postgres:// or postgresql://");
  const out: Record<string, string> = {};
  const host = u.searchParams.get("host") ?? decodeURIComponent(u.hostname);
  if (host) out.PGHOST = host;
  out.PGPORT = u.port || u.searchParams.get("port") || "5432";
  if (u.username) out.PGUSER = decodeURIComponent(u.username);
  if (u.password) out.PGPASSWORD = decodeURIComponent(u.password);
  const db = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (db) out.PGDATABASE = db;
  const ssl = u.searchParams.get("sslmode");
  if (ssl) out.PGSSLMODE = ssl;
  return out;
}

/** S3 credentials for a child: AWS_* (restic and WAL-G both read them), region and endpoint. */
function s3Env(s: BackupSettings, c: BackupCredentials): Record<string, string> {
  const { endpoint, region } = backupEndpoint(s);
  return {
    AWS_ACCESS_KEY_ID: c.accessKeyId,
    AWS_SECRET_ACCESS_KEY: c.secretAccessKey,
    AWS_DEFAULT_REGION: region,
    AWS_REGION: region,
    AWS_ENDPOINT: endpoint,
  };
}

/**
 * restic's environment: the process's own (PATH, HOME…) with the repository, its password and the
 * S3 keys. A session token or profile inherited from the server would mix accounts: removed.
 */
export function resticEnv(s: BackupSettings, c: BackupCredentials, base: Env = process.env): Env {
  if (!c.resticPassword) throw new Error("restic needs the repository password (settings.backup.resticPasswordRef)");
  const env: Env = { ...base, ...s3Env(s, c), RESTIC_REPOSITORY: backupResticRepository(s), RESTIC_PASSWORD: c.resticPassword };
  for (const k of ["AWS_SESSION_TOKEN", "AWS_PROFILE", "RESTIC_PASSWORD_FILE", "RESTIC_PASSWORD_COMMAND", "RESTIC_REPOSITORY_FILE"]) delete env[k];
  return env;
}

/** WAL-G's environment: the S3 prefix and keys, path-style addressing, and the database to connect to. */
export function walgEnv(s: BackupSettings, c: BackupCredentials, databaseUrl: string | undefined, base: Env = process.env): Env {
  const env: Env = {
    ...base,
    ...s3Env(s, c),
    WALG_S3_PREFIX: backupWalgPrefix(s),
    AWS_S3_FORCE_PATH_STYLE: "true",
    ...(databaseUrl ? pgEnvFromUrl(databaseUrl) : {}),
  };
  if (s.database.pgData) env.PGDATA = s.database.pgData;
  for (const k of ["AWS_SESSION_TOKEN", "AWS_PROFILE", "WALG_FILE_PREFIX", "WALG_GS_PREFIX", "WALG_AZ_PREFIX", "WALE_S3_PREFIX"]) delete env[k];
  return env;
}

/** pg_dump's environment: the database's libpq variables. */
export function pgDumpEnv(databaseUrl: string, base: Env = process.env): Env {
  return { ...base, ...pgEnvFromUrl(databaseUrl) };
}

/** restic's global options (not secret): path-style bucket addressing works on R2, OVH and S3 alike. */
export const RESTIC_GLOBAL_ARGS = ["-o", "s3.bucket-lookup=path"];

/** Always left out of the files backup: personal CLI sign-ins, restic's own cache, live database files (a snapshot is taken instead). */
export const INTERNAL_BACKUP_EXCLUDES = [".polpo-cli", ".polpo/cli-sessions.json", ".polpo/backup/cache", ".polpo/state.db-wal", ".polpo/state.db-shm"];

export function resticBackupArgs(paths: string[], excludes: string[], tags: string[]): string[] {
  const args = [...RESTIC_GLOBAL_ARGS, "backup", "--json", "--one-file-system"];
  for (const t of tags) args.push("--tag", t);
  for (const e of excludes) args.push("--exclude", e);
  return [...args, "--", ...paths];
}

export function resticForgetArgs(keep: BackupKeepPolicy, tag: string): string[] {
  return [
    ...RESTIC_GLOBAL_ARGS, "forget", "--prune", "--json", "--tag", tag, "--group-by", "host,tags",
    "--keep-daily", String(keep.daily), "--keep-weekly", String(keep.weekly), "--keep-monthly", String(keep.monthly),
  ];
}

export function walgRetainArgs(n: number): string[] {
  return ["delete", "retain", "FULL", String(n), "--confirm"];
}

/** Replace every secret (6+ characters) in a text. */
export function scrub(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  return out;
}

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The binary could not start (ENOENT…). */
  spawnError?: string;
}

export interface RunOptions {
  env: Env;
  cwd?: string;
  /** Kill it after this long (default: no limit). */
  timeoutMs?: number;
  /** Feed stdin from another process's stdout (pg_dump | restic backup --stdin). */
  stdinFrom?: ChildProcess;
  /** Keep at most this much of each stream (default 2 MB). */
  maxBytes?: number;
}

/** Run a binary to the end: exit code and (bounded) output. Never throws. */
export function runProcess(bin: string, args: string[], o: RunOptions): Promise<ProcResult> {
  const max = o.maxBytes ?? 2 * 1024 * 1024;
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(bin, args, { env: o.env as NodeJS.ProcessEnv, cwd: o.cwd, stdio: [o.stdinFrom ? "pipe" : "ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: "", spawnError: (err as Error).message });
      return;
    }
    let stdout = "";
    let stderr = "";
    let spawnError: string | undefined;
    child.stdout?.on("data", (d: Buffer) => { if (stdout.length < max) stdout += d.toString("utf-8"); });
    child.stderr?.on("data", (d: Buffer) => { if (stderr.length < max) stderr += d.toString("utf-8"); });
    if (o.stdinFrom?.stdout && child.stdin) {
      o.stdinFrom.stdout.pipe(child.stdin);
      child.stdin.on("error", () => { /* the reader ended first */ });
    }
    const timer = o.timeoutMs ? setTimeout(() => child.kill("SIGTERM"), o.timeoutMs) : undefined;
    timer?.unref?.();
    child.once("error", (err) => { spawnError = err.message; });
    child.once("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? (signal ? 128 : -1), stdout, stderr, ...(spawnError ? { spawnError } : {}) });
    });
  });
}

/** restic backup --json: the summary line (snapshot id, bytes added). */
export function parseResticSummary(stdout: string): { snapshotId?: string; bytesAdded?: number; filesNew?: number; filesChanged?: number } {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const m = JSON.parse(t) as Record<string, unknown>;
      if (m.message_type !== "summary") continue;
      return {
        ...(typeof m.snapshot_id === "string" ? { snapshotId: m.snapshot_id } : {}),
        ...(typeof m.data_added === "number" ? { bytesAdded: m.data_added } : {}),
        ...(typeof m.files_new === "number" ? { filesNew: m.files_new } : {}),
        ...(typeof m.files_changed === "number" ? { filesChanged: m.files_changed } : {}),
      };
    } catch { /* progress line */ }
  }
  return {};
}

/** restic's "no repository here" (exit 10 since 0.17, or its message): the repository is initialized on the first run. */
export function resticRepoMissing(r: ProcResult): boolean {
  return r.code === 10 || /repository does not exist|unable to open config file|Is there a repository at the following location/i.test(r.stderr);
}

/** The name of the base backup wal-g backup-push wrote (from its log). */
export function parseWalgBackupName(out: string): string | undefined {
  return /backup with name (base_[0-9A-Za-z_]+)/.exec(out)?.[1] ?? /(base_[0-9A-F]{24}(?:_D_[0-9A-F]{24})?)/.exec(out)?.[1];
}

export interface WalgBackup { name: string; time?: string; walFile?: string; size?: number }

/** wal-g backup-list --json (or --detail --json). */
export function parseWalgBackupList(stdout: string): WalgBackup[] {
  try {
    const list = JSON.parse(stdout.trim() || "[]") as Array<Record<string, unknown>>;
    if (!Array.isArray(list)) return [];
    return list.map((b) => ({
      name: String(b.backup_name ?? b.name ?? ""),
      ...(typeof (b.time ?? b.modify_time ?? b.start_time) === "string" ? { time: String(b.time ?? b.modify_time ?? b.start_time) } : {}),
      ...(typeof b.wal_file_name === "string" ? { walFile: b.wal_file_name } : {}),
      ...(typeof b.compressed_size === "number" ? { size: b.compressed_size } : {}),
    })).filter((b) => b.name);
  } catch { return []; }
}

export interface ResticSnapshot { id: string; shortId: string; time: string; tags: string[]; paths: string[]; hostname?: string; bytesAdded?: number }

/** restic snapshots --json. */
export function parseResticSnapshots(stdout: string): ResticSnapshot[] {
  try {
    const list = JSON.parse(stdout.trim() || "[]") as Array<Record<string, unknown>>;
    if (!Array.isArray(list)) return [];
    return list.map((s) => {
      const summary = s.summary as Record<string, unknown> | undefined;
      return {
        id: String(s.id ?? ""), shortId: String(s.short_id ?? String(s.id ?? "").slice(0, 8)), time: String(s.time ?? ""),
        tags: Array.isArray(s.tags) ? s.tags.map(String) : [], paths: Array.isArray(s.paths) ? s.paths.map(String) : [],
        ...(typeof s.hostname === "string" ? { hostname: s.hostname } : {}),
        ...(summary && typeof summary.data_added === "number" ? { bytesAdded: summary.data_added } : {}),
      };
    }).filter((s) => s.id);
  } catch { return []; }
}

/** Is a path inside (or equal to) another? */
export function isInside(child: string, parent: string): boolean {
  if (!isAbsolute(child) || !isAbsolute(parent)) return false;
  const c = child.replace(/\/+$/, "") + "/";
  const p = parent.replace(/\/+$/, "") + "/";
  return c.startsWith(p);
}
