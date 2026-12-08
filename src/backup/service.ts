/**
 * Instance backup (docs/backup.md): the runs, the schedule, the alerts and the restores behind every
 * surface (REST /api/v1/backup, MCP polpo_backup_*, Polpo's chat, the dashboard, `polpo backup`).
 *
 * - Files: restic backs up the project folder and .polpo (excludes applied; a SQLite database is
 *   copied with SQLite's online backup first) to s3:<endpoint>/<bucket>/<prefix>/files, then
 *   `restic forget --prune` keeps the daily / weekly / monthly snapshots of the policy. The repository
 *   is initialized on the first run.
 * - Database: "pitr" — WAL-G base backups on a schedule (`wal-g backup-push <PGDATA>`, then
 *   `wal-g delete retain FULL <n> --confirm`), every WAL segment pushed by Postgres itself through
 *   archive_command = 'polpo backup wal-push %p -d <dir>'; "dump" — `pg_dump -Fc` piped into
 *   `restic backup --stdin` in the same repository; "off".
 * - Keys: vault references resolved when a run starts (POLPO_BACKUP_ACCESS_KEY_ID,
 *   POLPO_BACKUP_SECRET_ACCESS_KEY and POLPO_BACKUP_RESTIC_PASSWORD win, for restores on a machine
 *   whose vault is not there yet), given to the binaries only through their environment.
 * - Alerts: a failed run, or a newest successful backup older than alerts.maxAgeHours, emits
 *   backup:alert (notification rules route it; without rules it goes to the instance's channels).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Cron } from "croner";
import {
  BACKUP_CREDENTIAL_NAMES, BACKUP_DEFAULTS, backupAges, normalizeBackupSettings, backupEndpoint, backupResticRepository, backupWalgPrefix, lastSuccessfulRun, pickCredential,
  type BackupResourceSettings, type BackupRun, type BackupSettings, type BackupVaultRef, type PolpoSettings, type VaultStore,
} from "@polpo-ai/core";
import {
  INTERNAL_BACKUP_EXCLUDES, RESTIC_GLOBAL_ARGS, binaryFor, findBinary, isInside, parseResticSnapshots, parseResticSummary, parseWalgBackupList,
  parseWalgBackupName, pgDumpEnv, resticBackupArgs, resticEnv, resticForgetArgs, resticRepoMissing, runProcess, scrub, walgEnv, walgRetainArgs,
  type BackupBinary, type BackupCredentials, type Env, type ProcResult, type ResticSnapshot, type RunOptions, type WalgBackup,
} from "./engine.js";
import { availableMemoryMB, hostLockOwner, hostLockPath, leanEnv, throttleTools, throttledCommand, tryHostLock, type ThrottleTools } from "./host.js";
import { BackupHistoryStore } from "./store.js";

export class BackupError extends Error {
  constructor(message: string, readonly status = 400, readonly code = "INVALID") {
    super(message);
    this.name = "BackupError";
  }
}

/** Where the dashboard sets backups up. */
export const BACKUP_SETTINGS_PATH = "/config?section=backup";

/** Environment variables that override the vault (restores on a machine without the vault). */
export const BACKUP_ENV_OVERRIDES = {
  accessKeyId: "POLPO_BACKUP_ACCESS_KEY_ID",
  secretAccessKey: "POLPO_BACKUP_SECRET_ACCESS_KEY",
  resticPassword: "POLPO_BACKUP_RESTIC_PASSWORD",
} as const;

export type BackupTrigger = BackupRun["trigger"];

export interface BinaryStatus { bin: string; path?: string; found: boolean; envVar: string }

export interface CredentialStatus { ref?: string; ok: boolean; source?: "vault" | "env"; detail: string }

export interface BackupStatus {
  configured: boolean;
  enabled: boolean;
  /** settings.backup (vault references only: never a key). */
  config?: BackupSettings;
  repository?: string;
  walgPrefix?: string;
  endpoint?: string;
  region?: string;
  binaries: Record<BackupBinary, BinaryStatus>;
  credentials: { accessKey: CredentialStatus; secretKey: CredentialStatus; resticPassword: CredentialStatus };
  /** Runs in progress. */
  running: Array<{ kind: string; startedAt: string; trigger: BackupTrigger; waiting?: "memory" | "host" }>;
  /** Newest first. */
  lastRuns: BackupRun[];
  /** The newest successful run of each kind (snapshot / base backup). */
  last: { files?: BackupRun; database?: BackupRun; verify?: BackupRun };
  ages: Array<{ kind: "files" | "database"; lastOkAt?: string; ageHours?: number; stale: boolean }>;
  alerts: Array<{ reason: "failed" | "stale" | "missing-binary" | "credentials"; kind: string; message: string }>;
  nextRuns: { files?: string; database?: string };
  /** pitr: pg_stat_archiver (archived / failed WAL segments, the last of each). */
  archiver?: Record<string, unknown> | { error: string };
  /** Missing binaries, credentials or settings, in words. */
  problems: string[];
}

export interface BackupServiceDeps {
  polpoDir: () => string;
  workDir: () => string;
  settings: () => PolpoSettings | undefined;
  vault: () => VaultStore | undefined;
  env?: () => Env;
  emit?: (event: "backup:run" | "backup:alert", payload: Record<string, unknown>) => void;
  /** pg_stat_archiver's row (default: queried with postgres.js on the instance's DATABASE_URL). */
  archiverStats?: (databaseUrl: string) => Promise<Record<string, unknown> | undefined>;
  /** Copy a live SQLite database (default: better-sqlite3's online backup). */
  sqliteSnapshot?: (src: string, dest: string) => Promise<void>;
  now?: () => number;
  /** The host's available memory in MB (default: MemAvailable). */
  availableMemoryMB?: () => number;
  /** Wait between checks while a run is queued (default: setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** nice / ionice / systemd-run on this host (default: looked up once). */
  throttleTools?: () => ThrottleTools;
  log?: (level: "info" | "warn", message: string) => void;
}

const newId = () => `bk_${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
const sec = (ms: number) => `${Math.round(ms / 100) / 10}s`;
/** The last lines of a tool's output, for an error message. */
const tail = (s: string, n = 6) => s.trim().split(/\r?\n/).filter(Boolean).slice(-n).join("\n").slice(-1500);

async function defaultSqliteSnapshot(src: string, dest: string): Promise<void> {
  const { createRequire } = await import("node:module");
  const Database = createRequire(import.meta.url)("better-sqlite3");
  const db = new Database(src, { readonly: true, fileMustExist: true });
  try { await db.backup(dest); } finally { db.close(); }
}

async function defaultArchiverStats(databaseUrl: string): Promise<Record<string, unknown> | undefined> {
  const postgres = (await import("postgres")).default;
  const sql = postgres(databaseUrl, { max: 1, idle_timeout: 5, connect_timeout: 10, onnotice: () => {} });
  try {
    const rows = await sql`select archived_count, last_archived_wal, last_archived_time, failed_count, last_failed_wal, last_failed_time, stats_reset from pg_stat_archiver`;
    const r = rows[0] as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : typeof v === "bigint" ? Number(v) : v]));
  } finally {
    await sql.end({ timeout: 2 }).catch(() => undefined);
  }
}

export class BackupService {
  readonly history: BackupHistoryStore;
  private running = new Map<string, { startedAt: string; trigger: BackupTrigger; waiting?: "memory" | "host" }>();
  private jobs: { files?: Cron; database?: Cron } = {};
  private alertTimer: ReturnType<typeof setInterval> | undefined;
  /** Stale alerts already sent (kind:lastOkAt), so each stale period alerts once. */
  private alerted = new Set<string>();
  private enabledSince: number | undefined;

  constructor(private readonly deps: BackupServiceDeps) {
    this.history = new BackupHistoryStore(deps.polpoDir);
  }

  private env(): Env {
    return this.deps.env?.() ?? process.env;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** settings.backup, normalized (undefined: not set up). */
  config(): BackupSettings | undefined {
    // the loaded polpo.json may hold settings.backup as written (older fields, hand edits): defaults filled in here
    return normalizeBackupSettings(this.deps.settings()?.backup);
  }

  private need(): BackupSettings {
    const cfg = this.config();
    if (!cfg) throw new BackupError(`Backups are not set up: Settings → Backup (${BACKUP_SETTINGS_PATH})`, 409, "NOT_CONFIGURED");
    return cfg;
  }

  databaseUrl(): string | undefined {
    const s = this.deps.settings() as (PolpoSettings & { databaseUrl?: string }) | undefined;
    return s?.databaseUrl || this.env().DATABASE_URL || undefined;
  }

  binaries(): Record<BackupBinary, BinaryStatus> {
    const env = this.env();
    const one = (which: BackupBinary, envVar: string): BinaryStatus => {
      const bin = binaryFor(which, env);
      const path = findBinary(bin, env);
      return { bin, found: !!path, envVar, ...(path ? { path } : {}) };
    };
    return { restic: one("restic", "POLPO_RESTIC_BIN"), walg: one("walg", "POLPO_WALG_BIN"), pgDump: one("pgDump", "POLPO_PG_DUMP_BIN") };
  }

  private bin(which: BackupBinary): string {
    const b = this.binaries()[which];
    if (!b.found) {
      const name = which === "walg" ? "wal-g" : which === "pgDump" ? "pg_dump" : "restic";
      throw new BackupError(`${name} is not installed on this server ("${b.bin}" is not on PATH; set ${b.envVar} to its path)`, 503, "MISSING_BINARY");
    }
    return b.path!;
  }

  // ── Credentials ───────────────────────────────────────────────────

  private async fromRef(ref: BackupVaultRef | undefined, names: readonly string[]): Promise<{ value?: string; detail: string }> {
    if (!ref) return { detail: "no vault entry chosen" };
    const where = `${ref.owner} / ${ref.service}${ref.field ? ` (${ref.field})` : ""}`;
    const vault = this.deps.vault();
    if (!vault) return { detail: `the vault is not available (${where})` };
    const entry = await vault.get(ref.owner, ref.service).catch(() => undefined);
    if (!entry) return { detail: `the vault entry ${where} is missing` };
    const value = pickCredential(entry.credentials, ref.field ? [ref.field] : [...names]);
    return value ? { value, detail: `vault ${where}` } : { detail: `the vault entry ${where} has no ${ref.field ? `field "${ref.field}"` : names.slice(0, 3).join(" / ")}` };
  }

  private async resolveOne(role: keyof typeof BACKUP_ENV_OVERRIDES, ref: BackupVaultRef | undefined, names: readonly string[]): Promise<{ value?: string; status: CredentialStatus }> {
    const envVar = BACKUP_ENV_OVERRIDES[role];
    const fromEnv = this.env()[envVar]?.trim();
    const refText = ref ? `${ref.owner} / ${ref.service}${ref.field ? ` (${ref.field})` : ""}` : undefined;
    if (fromEnv) return { value: fromEnv, status: { ...(refText ? { ref: refText } : {}), ok: true, source: "env", detail: `env ${envVar}` } };
    const r = await this.fromRef(ref, names);
    return { value: r.value, status: { ...(refText ? { ref: refText } : {}), ok: !!r.value, ...(r.value ? { source: "vault" as const } : {}), detail: r.detail } };
  }

  async credentialStatus(cfg = this.config()): Promise<BackupStatus["credentials"]> {
    const [a, s, p] = await Promise.all([
      this.resolveOne("accessKeyId", cfg?.accessKeyRef, BACKUP_CREDENTIAL_NAMES.accessKey),
      this.resolveOne("secretAccessKey", cfg?.secretKeyRef, BACKUP_CREDENTIAL_NAMES.secretKey),
      this.resolveOne("resticPassword", cfg?.resticPasswordRef, BACKUP_CREDENTIAL_NAMES.resticPassword),
    ]);
    return { accessKey: a.status, secretKey: s.status, resticPassword: p.status };
  }

  /** The keys of a run; restic: the repository password too. */
  async credentials(cfg: BackupSettings, opts: { restic: boolean }): Promise<BackupCredentials> {
    const [a, s, p] = await Promise.all([
      this.resolveOne("accessKeyId", cfg.accessKeyRef, BACKUP_CREDENTIAL_NAMES.accessKey),
      this.resolveOne("secretAccessKey", cfg.secretKeyRef, BACKUP_CREDENTIAL_NAMES.secretKey),
      opts.restic ? this.resolveOne("resticPassword", cfg.resticPasswordRef, BACKUP_CREDENTIAL_NAMES.resticPassword) : Promise.resolve(undefined),
    ]);
    const missing = [
      !a.value ? `access key: ${a.status.detail}` : "",
      !s.value ? `secret key: ${s.status.detail}` : "",
      p && !p.value ? `restic password: ${p.status.detail}` : "",
    ].filter(Boolean);
    if (missing.length) throw new BackupError(`Backup credentials are missing — ${missing.join("; ")}`, 409, "CREDENTIALS");
    return { accessKeyId: a.value!, secretAccessKey: s.value!, ...(p?.value ? { resticPassword: p.value } : {}) };
  }

  private secrets(c: BackupCredentials): string[] {
    const url = this.databaseUrl();
    let pg: string | undefined;
    try { pg = url ? decodeURIComponent(new URL(url).password) : undefined; } catch { pg = undefined; }
    return [c.accessKeyId, c.secretAccessKey, c.resticPassword, pg].filter((x): x is string => !!x);
  }

  private failure(r: ProcResult, what: string, secrets: string[]): string {
    if (r.spawnError) return `${what} could not start: ${r.spawnError}`;
    return scrub(`${what} failed (exit ${r.code})${r.stderr.trim() || r.stdout.trim() ? `: ${tail(r.stderr || r.stdout)}` : ""}`, secrets);
  }

  // ── Status ────────────────────────────────────────────────────────

  async status(opts: { archiver?: boolean } = {}): Promise<BackupStatus> {
    const cfg = this.config();
    const binaries = this.binaries();
    const credentials = await this.credentialStatus(cfg);
    const runs = this.history.list(20);
    const all = this.history.list();
    const problems: string[] = [];
    const alerts: BackupStatus["alerts"] = [];
    if (cfg) {
      if (!binaries.restic.found) problems.push(`restic is not installed (set ${binaries.restic.envVar} or put it on PATH)`);
      if (cfg.database.mode === "pitr" && !binaries.walg.found) problems.push(`wal-g is not installed (set ${binaries.walg.envVar} or put it on PATH)`);
      if (cfg.database.mode === "dump" && !binaries.pgDump.found) problems.push(`pg_dump is not installed (set ${binaries.pgDump.envVar} or put it on PATH)`);
      if (cfg.database.mode !== "off" && !this.databaseUrl()) problems.push("the database backup needs DATABASE_URL (settings.storage postgres)");
      if (cfg.database.mode === "pitr" && !cfg.database.pgData) problems.push("pitr needs database.pgData (the cluster's data directory)");
      for (const [k, c] of Object.entries(credentials)) if (!c.ok) problems.push(`${k}: ${c.detail}`);
      if (cfg.enabled) {
        for (const p of problems) alerts.push({ reason: p.includes("not installed") ? "missing-binary" : "credentials", kind: p.startsWith("wal-g") || p.startsWith("pg_dump") ? "database" : "files", message: p });
      }
    }
    const ages = cfg ? backupAges(cfg, all, this.now()) : [];
    if (cfg?.enabled) {
      for (const a of ages) {
        if (a.stale) alerts.push({ reason: "stale", kind: a.kind, message: `the newest successful ${a.kind} backup is ${a.ageHours} hours old (alert above ${cfg.alerts.maxAgeHours})` });
      }
      for (const kind of ["files", "database", "verify"] as const) {
        const latest = all.find((r) => r.kind === kind);
        if (latest && !latest.ok) alerts.push({ reason: "failed", kind, message: `the last ${kind} run failed: ${latest.error ?? "error"}` });
      }
    }
    let archiver: BackupStatus["archiver"];
    const url = this.databaseUrl();
    if (cfg?.database.mode === "pitr" && url && opts.archiver !== false) {
      try {
        archiver = await (this.deps.archiverStats ?? defaultArchiverStats)(url);
      } catch (err) {
        archiver = { error: scrub((err as Error).message, [url]) };
      }
    }
    const last = {
      ...(lastSuccessfulRun(all, "files") ? { files: lastSuccessfulRun(all, "files") } : {}),
      ...(lastSuccessfulRun(all, "database") ? { database: lastSuccessfulRun(all, "database") } : {}),
      ...(all.find((r) => r.kind === "verify") ? { verify: all.find((r) => r.kind === "verify") } : {}),
    };
    const ep = cfg ? backupEndpoint(cfg) : undefined;
    return {
      configured: !!cfg,
      enabled: !!cfg?.enabled,
      ...(cfg ? { config: cfg, repository: backupResticRepository(cfg), walgPrefix: backupWalgPrefix(cfg), endpoint: ep!.endpoint, region: ep!.region } : {}),
      binaries,
      credentials,
      running: [...this.running.entries()].map(([kind, r]) => ({ kind, ...r })),
      lastRuns: runs,
      last,
      ages,
      alerts,
      nextRuns: this.nextRuns(),
      ...(archiver ? { archiver } : {}),
      problems,
    };
  }

  // ── Runs ──────────────────────────────────────────────────────────

  private record(run: BackupRun): BackupRun {
    this.history.add(run);
    this.deps.emit?.("backup:run", {
      id: run.id, kind: run.kind, trigger: run.trigger, ok: run.ok, durationMs: run.durationMs,
      ...(run.mode ? { mode: run.mode } : {}), ...(run.snapshotId ? { snapshotId: run.snapshotId } : {}), ...(run.backupName ? { backupName: run.backupName } : {}),
      ...(run.bytesAdded !== undefined ? { bytesAdded: run.bytesAdded } : {}), ...(run.error ? { error: run.error } : {}),
    });
    if (!run.ok && run.kind !== "test") {
      this.deps.emit?.("backup:alert", {
        reason: "failed", kind: run.kind, message: `The ${run.kind} backup${run.mode ? ` (${run.mode})` : ""} failed: ${run.error ?? "error"}`,
        ...(run.error ? { error: run.error } : {}),
      });
    }
    return run;
  }

  /** Run one kind under its lock; the run is recorded (and alerted when it fails) whatever happens. */
  private async locked(kind: "files" | "database" | "verify", trigger: BackupTrigger, fn: (run: BackupRun) => Promise<Partial<BackupRun>>, init: Partial<BackupRun> = {}): Promise<BackupRun> {
    if (this.running.has(kind)) throw new BackupError(`A ${kind} backup is already running`, 409, "RUNNING");
    const started = this.now();
    const run: BackupRun = { id: newId(), kind, trigger, startedAt: new Date(started).toISOString(), durationMs: 0, ok: false, ...init };
    this.running.set(kind, { startedAt: run.startedAt, trigger });
    let release: (() => void) | undefined;
    try {
      release = await this.gate(kind, trigger);
      const out = await fn(run);
      return this.record({ ...run, ...out, ok: out.ok ?? true, durationMs: this.now() - started });
    } catch (err) {
      return this.record({ ...run, ok: false, durationMs: this.now() - started, error: (err as Error).message });
    } finally {
      release?.();
      this.running.delete(kind);
    }
  }

  private resources(): BackupResourceSettings {
    return this.config()?.resources ?? BACKUP_DEFAULTS.resources;
  }

  /**
   * Wait for a turn: one heavy run at a time on the host (all instances), and a scheduled run also
   * waits while available memory is under resources.minFreeMemoryMB. Gives up after waitMaxMinutes
   * (the run is recorded as skipped); a manual run never waits for memory.
   */
  private async gate(kind: string, trigger: BackupTrigger): Promise<() => void> {
    const r = this.resources();
    const deadline = this.now() + r.waitMaxMinutes * 60_000;
    const lockPath = hostLockPath(this.env());
    const label = `${resolve(this.deps.polpoDir())} ${kind}`;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((res) => { const t = setTimeout(res, ms); t.unref?.(); }));
    for (;;) {
      let waiting: "memory" | "host" | undefined;
      let free: number | undefined;
      if (trigger === "schedule" && r.minFreeMemoryMB > 0) {
        free = (this.deps.availableMemoryMB ?? availableMemoryMB)();
        if (free < r.minFreeMemoryMB) waiting = "memory";
      }
      if (!waiting) {
        const release = tryHostLock(lockPath, label);
        if (release) {
          const cur = this.running.get(kind);
          if (cur?.waiting) this.running.set(kind, { startedAt: cur.startedAt, trigger: cur.trigger });
          return release;
        }
        waiting = "host";
      }
      if (this.now() >= deadline) {
        const why = waiting === "memory"
          ? `available memory stayed under ${r.minFreeMemoryMB} MB (${free} MB)`
          : `another backup on this host was still running (${hostLockOwner(lockPath) ?? "unknown"})`;
        throw new BackupError(`Skipped after waiting ${r.waitMaxMinutes} min: ${why}`, 409, "SKIPPED");
      }
      const cur = this.running.get(kind);
      if (cur && cur.waiting !== waiting) {
        this.running.set(kind, { ...cur, waiting });
        this.deps.log?.("info", `${kind} backup waiting for ${waiting === "memory" ? "free memory" : "another backup on this host"}`);
      }
      await sleep(60_000);
    }
  }

  /** A heavy run (restic backup / forget / check, WAL-G backup-push / delete): low priority, memory-capped, lean. */
  private heavy(bin: string, args: string[], o: RunOptions): Promise<ProcResult> {
    const cmd = throttledCommand(bin, args, this.resources(), (this.deps.throttleTools ?? (() => throttleTools(this.env())))());
    return runProcess(cmd.bin, cmd.args, { ...o, env: leanEnv(o.env) });
  }

  /** Make sure the restic repository exists (restic init on the first run). */
  private async ensureRepo(restic: string, env: Env, secrets: string[]): Promise<"exists" | "created"> {
    const cat = await runProcess(restic, [...RESTIC_GLOBAL_ARGS, "cat", "config"], { env, timeoutMs: 120_000 });
    if (cat.code === 0) return "exists";
    if (!resticRepoMissing(cat)) throw new BackupError(this.failure(cat, "restic (opening the repository)", secrets), 502, "UPSTREAM");
    const init = await runProcess(restic, [...RESTIC_GLOBAL_ARGS, "init"], { env, timeoutMs: 120_000 });
    if (init.code !== 0) throw new BackupError(this.failure(init, "restic init", secrets), 502, "UPSTREAM");
    return "created";
  }

  /** What the files backup covers: the project folder, and .polpo when it lives elsewhere. */
  backupPaths(): string[] {
    const workDir = resolve(this.deps.workDir());
    const polpoDir = resolve(this.deps.polpoDir());
    return isInside(polpoDir, workDir) ? [workDir] : [workDir, polpoDir];
  }

  async runFiles(trigger: BackupTrigger = "manual"): Promise<BackupRun> {
    const cfg = this.need();
    return this.locked("files", trigger, async () => {
      const restic = this.bin("restic");
      const creds = await this.credentials(cfg, { restic: true });
      const secrets = this.secrets(creds);
      const env = resticEnv(cfg, creds, this.env());
      const repo = await this.ensureRepo(restic, env, secrets);
      const excludes = [...INTERNAL_BACKUP_EXCLUDES, ...cfg.files.excludes];
      // a Postgres data directory inside the project is never copied as files (WAL-G or pg_dump does it)
      if (cfg.database.pgData && isInside(resolve(cfg.database.pgData), resolve(this.deps.workDir()))) excludes.push(resolve(cfg.database.pgData));
      const snapshot = await this.sqliteCopy(excludes);
      try {
        const r = await this.heavy(restic, resticBackupArgs(this.backupPaths(), excludes, ["polpo", "files"]), { env, cwd: this.deps.workDir() });
        // exit 3: some files could not be read; the snapshot exists
        if (r.code !== 0 && r.code !== 3) throw new BackupError(this.failure(r, "restic backup", secrets), 502, "UPSTREAM");
        const summary = parseResticSummary(r.stdout);
        const forget = await this.heavy(restic, resticForgetArgs(cfg.files.keep, "files"), { env });
        const detail = [
          repo === "created" ? "repository initialized" : "",
          summary.filesNew !== undefined ? `${summary.filesNew} new, ${summary.filesChanged ?? 0} changed files` : "",
          r.code === 3 ? "some files could not be read" : "",
          forget.code === 0 ? `retention ${cfg.files.keep.daily}d/${cfg.files.keep.weekly}w/${cfg.files.keep.monthly}m applied` : this.failure(forget, "restic forget --prune", secrets),
        ].filter(Boolean).join("; ");
        return { ...(summary.snapshotId ? { snapshotId: summary.snapshotId } : {}), ...(summary.bytesAdded !== undefined ? { bytesAdded: summary.bytesAdded } : {}), detail };
      } finally {
        if (snapshot) rmSync(snapshot, { force: true });
      }
    });
  }

  /** SQLite storage: an online copy of state.db goes in the backup instead of the live file. */
  private async sqliteCopy(excludes: string[]): Promise<string | undefined> {
    const s = this.deps.settings() as (PolpoSettings & { storage?: string }) | undefined;
    const live = join(this.deps.polpoDir(), "state.db");
    if (s?.storage !== "sqlite" || !existsSync(live)) return undefined;
    const dest = join(this.history.dir, "state-snapshot.db");
    try {
      mkdirSync(this.history.dir, { recursive: true, mode: 0o700 });
      rmSync(dest, { force: true });
      await (this.deps.sqliteSnapshot ?? defaultSqliteSnapshot)(live, dest);
      excludes.push(live);
      return dest;
    } catch (err) {
      this.deps.log?.("warn", `SQLite snapshot failed, the live file is backed up instead: ${(err as Error).message}`);
      return undefined;
    }
  }

  async runDatabase(trigger: BackupTrigger = "manual"): Promise<BackupRun> {
    const cfg = this.need();
    if (cfg.database.mode === "off") throw new BackupError("Database backups are off (settings.backup.database.mode)", 409, "DATABASE_OFF");
    const mode = cfg.database.mode;
    return this.locked("database", trigger, async () => {
      const url = this.databaseUrl();
      if (!url) throw new BackupError("The database backup needs DATABASE_URL (Postgres storage)", 409, "NO_DATABASE");
      return mode === "pitr" ? this.basebackup(cfg, url) : this.dump(cfg, url);
    }, { mode });
  }

  private async basebackup(cfg: BackupSettings, url: string): Promise<Partial<BackupRun>> {
    const walg = this.bin("walg");
    if (!cfg.database.pgData) throw new BackupError("pitr needs settings.backup.database.pgData (the cluster's data directory)", 409, "NO_PGDATA");
    const creds = await this.credentials(cfg, { restic: false });
    const secrets = this.secrets(creds);
    const env = walgEnv(cfg, creds, url, this.env());
    const r = await this.heavy(walg, ["backup-push", cfg.database.pgData], { env });
    if (r.code !== 0) throw new BackupError(this.failure(r, "wal-g backup-push", secrets), 502, "UPSTREAM");
    const backupName = parseWalgBackupName(`${r.stdout}\n${r.stderr}`);
    const retain = await this.heavy(walg, walgRetainArgs(cfg.database.retainBaseBackups), { env, timeoutMs: 30 * 60_000 });
    return {
      mode: "pitr", ...(backupName ? { backupName } : {}),
      detail: retain.code === 0 ? `kept the newest ${cfg.database.retainBaseBackups} base backups` : this.failure(retain, "wal-g delete retain", secrets),
    };
  }

  private async dump(cfg: BackupSettings, url: string): Promise<Partial<BackupRun>> {
    const restic = this.bin("restic");
    const pgDump = this.bin("pgDump");
    const creds = await this.credentials(cfg, { restic: true });
    const secrets = this.secrets(creds);
    const env = resticEnv(cfg, creds, this.env());
    await this.ensureRepo(restic, env, secrets);
    const dumpEnv = pgDumpEnv(url, this.env());
    const dumpCmd = throttledCommand(pgDump, ["-Fc", "--no-password"], this.resources(), (this.deps.throttleTools ?? (() => throttleTools(this.env())))());
    const dumper = spawn(dumpCmd.bin, dumpCmd.args, { env: dumpEnv as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let dumpErr = "";
    dumper.stderr?.on("data", (d: Buffer) => { if (dumpErr.length < 64_000) dumpErr += d.toString("utf-8"); });
    const dumped = new Promise<number>((res) => {
      dumper.once("error", (err) => { dumpErr += err.message; res(-1); });
      dumper.once("close", (code) => res(code ?? -1));
    });
    const r = await this.heavy(restic, [...RESTIC_GLOBAL_ARGS, "backup", "--json", "--stdin", "--stdin-filename", "database.dump", "--tag", "polpo", "--tag", "database"], { env, stdinFrom: dumper });
    const dumpCode = await dumped;
    if (dumpCode !== 0) throw new BackupError(scrub(`pg_dump failed (exit ${dumpCode})${dumpErr ? `: ${tail(dumpErr)}` : ""}`, secrets), 502, "UPSTREAM");
    if (r.code !== 0) throw new BackupError(this.failure(r, "restic backup --stdin", secrets), 502, "UPSTREAM");
    const summary = parseResticSummary(r.stdout);
    const forget = await this.heavy(restic, resticForgetArgs(cfg.files.keep, "database"), { env });
    return {
      mode: "dump", ...(summary.snapshotId ? { snapshotId: summary.snapshotId } : {}), ...(summary.bytesAdded !== undefined ? { bytesAdded: summary.bytesAdded } : {}),
      detail: forget.code === 0 ? "pg_dump -Fc into the restic repository" : this.failure(forget, "restic forget --prune", secrets),
    };
  }

  /** files, database or both (the database first: it is the more time-sensitive). */
  async run(kind: "files" | "database" | "all", trigger: BackupTrigger = "manual"): Promise<BackupRun[]> {
    const cfg = this.need();
    if (kind === "files") return [await this.runFiles(trigger)];
    if (kind === "database") return [await this.runDatabase(trigger)];
    const out: BackupRun[] = [];
    if (cfg.database.mode !== "off") out.push(await this.runDatabase(trigger));
    out.push(await this.runFiles(trigger));
    return out;
  }

  /** Start a run in the background (the REST / MCP answer at once; status shows it running). */
  start(kind: "files" | "database" | "all", trigger: BackupTrigger = "manual"): { started: string[] } {
    const cfg = this.need();
    const kinds = kind === "all" ? (cfg.database.mode === "off" ? ["files"] : ["database", "files"]) : [kind];
    if (kind === "database" && cfg.database.mode === "off") throw new BackupError("Database backups are off (settings.backup.database.mode)", 409, "DATABASE_OFF");
    for (const k of kinds) if (this.running.has(k)) throw new BackupError(`A ${k} backup is already running`, 409, "RUNNING");
    void this.run(kind, trigger).catch((err) => this.deps.log?.("warn", `backup ${kind} failed: ${(err as Error).message}`));
    return { started: kinds };
  }

  // ── Verify, test, snapshots ───────────────────────────────────────

  /** restic check --read-data-subset=1% and wal-g backup-list. */
  async verify(trigger: BackupTrigger = "manual"): Promise<BackupRun & { restic?: { ok: boolean; output: string }; walg?: { ok: boolean; backups: number; output?: string } }> {
    const cfg = this.need();
    let restic: { ok: boolean; output: string } | undefined;
    let walg: { ok: boolean; backups: number; output?: string } | undefined;
    const run = await this.locked("verify", trigger, async () => {
      const bin = this.bin("restic");
      const creds = await this.credentials(cfg, { restic: true });
      const secrets = this.secrets(creds);
      const r = await this.heavy(bin, [...RESTIC_GLOBAL_ARGS, "check", "--read-data-subset=1%"], { env: resticEnv(cfg, creds, this.env()) });
      restic = { ok: r.code === 0, output: scrub(tail(`${r.stdout}\n${r.stderr}`, 12), secrets) };
      if (cfg.database.mode === "pitr") {
        const w = await this.walgList(cfg, creds).catch((err: Error) => ({ ok: false, backups: [] as WalgBackup[], output: err.message }));
        walg = { ok: w.ok, backups: w.backups.length, ...(w.output ? { output: scrub(w.output, secrets) } : {}) };
      }
      const problems = [!restic.ok ? `restic check: ${restic.output}` : "", walg && !walg.ok ? `wal-g backup-list: ${walg.output ?? "failed"}` : "", walg?.ok && walg.backups === 0 ? "wal-g has no base backup yet" : ""].filter(Boolean);
      if (problems.length) throw new BackupError(problems.join("; "), 502, "VERIFY_FAILED");
      return { detail: `restic check (1% of the data) ok${walg ? `; ${walg.backups} WAL-G base backups` : ""}` };
    });
    return { ...run, ...(restic ? { restic } : {}), ...(walg ? { walg } : {}) };
  }

  private async walgList(cfg: BackupSettings, creds: BackupCredentials): Promise<{ ok: boolean; backups: WalgBackup[]; output?: string }> {
    const walg = this.bin("walg");
    const r = await runProcess(walg, ["backup-list", "--json"], { env: walgEnv(cfg, creds, this.databaseUrl(), this.env()), timeoutMs: 120_000 });
    if (r.code !== 0) return { ok: false, backups: [], output: this.failure(r, "wal-g backup-list", this.secrets(creds)) };
    return { ok: true, backups: parseWalgBackupList(r.stdout) };
  }

  /** Connect to the bucket: restic cat config (the repository is created on the first run when missing). */
  async test(): Promise<{ ok: boolean; repository: "exists" | "missing"; detail: string; walg?: { ok: boolean; backups: number; detail?: string } }> {
    const cfg = this.need();
    const restic = this.bin("restic");
    const creds = await this.credentials(cfg, { restic: true });
    const secrets = this.secrets(creds);
    const started = this.now();
    const r = await runProcess(restic, [...RESTIC_GLOBAL_ARGS, "cat", "config"], { env: resticEnv(cfg, creds, this.env()), timeoutMs: 60_000 });
    let out: { ok: boolean; repository: "exists" | "missing"; detail: string; walg?: { ok: boolean; backups: number; detail?: string } };
    if (r.code === 0) out = { ok: true, repository: "exists", detail: `The bucket answered: the repository ${backupResticRepository(cfg)} exists.` };
    else if (resticRepoMissing(r)) out = { ok: true, repository: "missing", detail: `The bucket answered; there is no repository yet at ${backupResticRepository(cfg)}: the first run creates it.` };
    else out = { ok: false, repository: "missing", detail: this.failure(r, "restic", secrets) };
    if (out.ok && cfg.database.mode === "pitr" && this.binaries().walg.found) {
      const w = await this.walgList(cfg, creds);
      out.walg = { ok: w.ok, backups: w.backups.length, ...(w.output ? { detail: w.output } : {}) };
    }
    this.history.add({ id: newId(), kind: "test", trigger: "manual", startedAt: new Date(started).toISOString(), durationMs: this.now() - started, ok: out.ok, detail: out.detail, ...(out.ok ? {} : { error: out.detail }) });
    return out;
  }

  /** The restic snapshots (files and dumps) and, with pitr, the WAL-G base backups. */
  async snapshots(): Promise<{ files: ResticSnapshot[]; database: ResticSnapshot[]; baseBackups?: WalgBackup[]; errors: string[] }> {
    const cfg = this.need();
    const errors: string[] = [];
    const restic = this.bin("restic");
    const creds = await this.credentials(cfg, { restic: true });
    const secrets = this.secrets(creds);
    const r = await runProcess(restic, [...RESTIC_GLOBAL_ARGS, "snapshots", "--json"], { env: resticEnv(cfg, creds, this.env()), timeoutMs: 120_000 });
    let list: ResticSnapshot[] = [];
    if (r.code === 0) list = parseResticSnapshots(r.stdout);
    else if (!resticRepoMissing(r)) errors.push(this.failure(r, "restic snapshots", secrets));
    list.sort((a, b) => b.time.localeCompare(a.time));
    let baseBackups: WalgBackup[] | undefined;
    if (cfg.database.mode === "pitr") {
      const w = await this.walgList(cfg, creds).catch((err: Error) => ({ ok: false, backups: [] as WalgBackup[], output: err.message }));
      if (!w.ok) errors.push(w.output ?? "wal-g backup-list failed");
      baseBackups = w.backups.slice().reverse();
    }
    return {
      files: list.filter((s) => s.tags.includes("files")),
      database: list.filter((s) => s.tags.includes("database")),
      ...(baseBackups ? { baseBackups } : {}),
      errors,
    };
  }

  // ── Postgres archive_command / restore_command ────────────────────

  /** archive_command: push one WAL segment. The exit code goes back to Postgres (non-zero: it retries). */
  async walPush(walPath: string): Promise<{ code: number; error?: string }> {
    const cfg = this.need();
    const walg = this.bin("walg");
    const creds = await this.credentials(cfg, { restic: false });
    const r = await runProcess(walg, ["wal-push", walPath], { env: walgEnv(cfg, creds, this.databaseUrl(), this.env()), timeoutMs: 10 * 60_000 });
    return r.code === 0 ? { code: 0 } : { code: r.code > 0 ? r.code : 1, error: this.failure(r, "wal-g wal-push", this.secrets(creds)) };
  }

  /** restore_command: fetch one WAL segment (non-zero when there is none: recovery ends there). */
  async walFetch(walName: string, destPath: string): Promise<{ code: number; error?: string }> {
    const cfg = this.need();
    const walg = this.bin("walg");
    const creds = await this.credentials(cfg, { restic: false });
    const r = await runProcess(walg, ["wal-fetch", walName, destPath], { env: walgEnv(cfg, creds, undefined, this.env()), timeoutMs: 10 * 60_000 });
    return r.code === 0 ? { code: 0 } : { code: r.code > 0 ? r.code : 1, error: this.failure(r, "wal-g wal-fetch", this.secrets(creds)) };
  }

  // ── Restores (never into the live instance) ──────────────────────

  /** Restore a files snapshot into an empty folder outside the instance. */
  async restoreFiles(o: { snapshot: string; target: string }): Promise<{ target: string; snapshot: string; detail: string }> {
    const cfg = this.need();
    const target = resolve(o.target);
    const live = [resolve(this.deps.workDir()), resolve(this.deps.polpoDir())];
    if (live.some((d) => isInside(target, d) || isInside(d, target))) {
      throw new BackupError(`Refusing to restore into the live instance (${target} overlaps ${live.join(" / ")}): give an empty folder elsewhere and copy what you need`, 400, "LIVE_TARGET");
    }
    if (existsSync(target) && readdirSync(target).length > 0) throw new BackupError(`${target} is not empty: restore into an empty folder`, 400, "NOT_EMPTY");
    if (!/^(latest|[0-9a-f]{8,64})$/i.test(o.snapshot)) throw new BackupError("snapshot: a restic snapshot id or \"latest\"", 400, "INVALID");
    const restic = this.bin("restic");
    const creds = await this.credentials(cfg, { restic: true });
    const secrets = this.secrets(creds);
    mkdirSync(target, { recursive: true });
    const args = [...RESTIC_GLOBAL_ARGS, "restore", o.snapshot, "--target", target];
    if (o.snapshot.toLowerCase() === "latest") args.push("--tag", "files");
    const r = await runProcess(restic, args, { env: resticEnv(cfg, creds, this.env()) });
    if (r.code !== 0) throw new BackupError(this.failure(r, "restic restore", secrets), 502, "UPSTREAM");
    return { target, snapshot: o.snapshot, detail: scrub(tail(r.stdout || r.stderr, 3), secrets) };
  }

  /**
   * Point-in-time recovery into a new, empty data directory: the newest base backup before the
   * target time (wal-g backup-fetch), recovery.signal, and restore_command / recovery_target_time in
   * postgresql.auto.conf. Start Postgres on that directory (another port) to replay WAL up to the time.
   */
  async restoreDb(o: { targetTime: string; pgdata: string; polpoCommand?: string; instanceDir?: string }): Promise<{ pgdata: string; backup: string; targetTime: string; next: string[] }> {
    const cfg = this.need();
    const t = Date.parse(o.targetTime);
    if (!Number.isFinite(t)) throw new BackupError("--target-time must be an ISO date-time, e.g. 2026-12-08T10:30:00Z", 400, "INVALID");
    const pgdata = resolve(o.pgdata);
    if (cfg.database.pgData && (isInside(pgdata, resolve(cfg.database.pgData)) || isInside(resolve(cfg.database.pgData), pgdata))) {
      throw new BackupError(`Refusing to restore over the running cluster's data directory (${cfg.database.pgData})`, 400, "LIVE_TARGET");
    }
    if (existsSync(pgdata) && readdirSync(pgdata).length > 0) {
      throw new BackupError(`${pgdata} is not empty${existsSync(join(pgdata, "postmaster.pid")) ? " (a cluster may be running there)" : ""}: give a new, empty directory`, 400, "NOT_EMPTY");
    }
    const walg = this.bin("walg");
    const creds = await this.credentials(cfg, { restic: false });
    const secrets = this.secrets(creds);
    const list = await this.walgList(cfg, creds);
    if (!list.ok) throw new BackupError(list.output ?? "wal-g backup-list failed", 502, "UPSTREAM");
    const before = list.backups.filter((b) => !b.time || Date.parse(b.time) <= t);
    const chosen = before.at(-1);
    if (!chosen) throw new BackupError(`No base backup before ${o.targetTime}: the oldest is ${list.backups[0]?.time ?? "none"}`, 409, "NO_BASE_BACKUP");
    mkdirSync(pgdata, { recursive: true, mode: 0o700 });
    const r = await runProcess(walg, ["backup-fetch", pgdata, chosen.name], { env: walgEnv(cfg, creds, undefined, this.env()) });
    if (r.code !== 0) throw new BackupError(this.failure(r, "wal-g backup-fetch", secrets), 502, "UPSTREAM");
    const polpo = o.polpoCommand ?? defaultPolpoCommand();
    const dir = o.instanceDir ?? resolve(this.deps.workDir());
    writeFileSync(join(pgdata, "recovery.signal"), "", { mode: 0o600 });
    appendFileSync(join(pgdata, "postgresql.auto.conf"), [
      "",
      `# Point-in-time recovery written by polpo backup restore-db (${new Date(this.now()).toISOString()})`,
      `restore_command = '${polpo} backup wal-fetch %f %p -d ${dir.replace(/'/g, "''")}'`,
      `recovery_target_time = '${pgTimestamp(t)}'`,
      "recovery_target_action = 'promote'",
      // a restored cluster must not archive into the live instance's WAL history
      "archive_mode = 'off'",
      "",
    ].join("\n"), { mode: 0o600 });
    return {
      pgdata, backup: chosen.name, targetTime: new Date(t).toISOString(),
      next: [
        `chown -R postgres:postgres ${pgdata} && chmod 700 ${pgdata}`,
        `pg_ctl -D ${pgdata} -o "-p 5433" start   # another port: replays WAL up to the target time, then promotes`,
        "check the data (psql -p 5433), then point DATABASE_URL at it or pg_dump what you need",
      ],
    };
  }

  // ── Schedule and alerts ───────────────────────────────────────────

  nextRuns(): { files?: string; database?: string } {
    const at = (c?: Cron) => { try { return c?.nextRun()?.toISOString(); } catch { return undefined; } };
    const files = at(this.jobs.files);
    const database = at(this.jobs.database);
    return { ...(files ? { files } : {}), ...(database ? { database } : {}) };
  }

  /** (Re)register the schedule from settings.backup. Idempotent. */
  reload(): void {
    this.stop();
    const cfg = this.config();
    if (!cfg?.enabled) { this.enabledSince = undefined; return; }
    this.enabledSince ??= this.now();
    const job = (cron: string, what: string, fn: () => Promise<unknown>) => {
      try {
        return new Cron(cron, { protect: true }, () => { void fn().catch((err) => this.deps.log?.("warn", `scheduled ${what} backup: ${(err as Error).message}`)); });
      } catch (err) {
        this.deps.log?.("warn", `invalid backup schedule for ${what} "${cron}": ${(err as Error).message}`);
        return undefined;
      }
    };
    this.jobs.files = job(cfg.files.schedule, "files", () => this.runFiles("schedule"));
    if (cfg.database.mode !== "off") {
      this.jobs.database = job(cfg.database.mode === "pitr" ? cfg.database.baseBackupSchedule : cfg.database.dumpSchedule, "database", () => this.runDatabase("schedule"));
    }
    this.alertTimer = setInterval(() => this.checkAlerts(), 15 * 60_000);
    this.alertTimer.unref?.();
  }

  stop(): void {
    for (const j of Object.values(this.jobs)) { try { j?.stop(); } catch { /* ignore */ } }
    this.jobs = {};
    if (this.alertTimer) clearInterval(this.alertTimer);
    this.alertTimer = undefined;
  }

  /** Emit backup:alert for each kind whose newest successful backup is too old (once per stale period). Returns what it emitted. */
  checkAlerts(): Array<Record<string, unknown>> {
    const cfg = this.config();
    if (!cfg?.enabled) return [];
    const out: Array<Record<string, unknown>> = [];
    const now = this.now();
    for (const a of backupAges(cfg, this.history.list(), now)) {
      if (this.running.has(a.kind)) continue;
      let key: string | undefined;
      let message = "";
      if (a.stale) {
        key = `${a.kind}:${a.lastOkAt}`;
        message = `The newest successful ${a.kind} backup is ${a.ageHours} hours old (alert above ${cfg.alerts.maxAgeHours} hours).`;
      } else if (!a.lastOkAt && this.enabledSince !== undefined && now - this.enabledSince > cfg.alerts.maxAgeHours * 3_600_000) {
        key = `${a.kind}:never`;
        message = `There is no successful ${a.kind} backup ${cfg.alerts.maxAgeHours} hours after backups were enabled.`;
      }
      if (!key || this.alerted.has(key)) continue;
      this.alerted.add(key);
      const payload = { reason: "stale", kind: a.kind, message, maxAgeHours: cfg.alerts.maxAgeHours, ...(a.lastOkAt ? { lastOkAt: a.lastOkAt } : {}), ...(a.ageHours !== undefined ? { ageHours: a.ageHours } : {}) };
      this.deps.emit?.("backup:alert", payload);
      out.push(payload);
    }
    return out;
  }

  /** For the docs and the dashboard: what to put in postgresql.conf. */
  postgresConf(instanceDir = resolve(this.deps.workDir()), polpoCommand = defaultPolpoCommand()): string[] {
    return [
      "wal_level = replica",
      "archive_mode = on",
      `archive_command = '${polpoCommand} backup wal-push %p -d ${instanceDir.replace(/'/g, "''")}'`,
      "archive_timeout = 60",
    ];
  }

}

/** One service per .polpo folder (the server and its routes share it). */
const services = new Map<string, BackupService>();
export function backupServiceFor(polpoDir: string): BackupService | undefined {
  return services.get(resolve(polpoDir));
}
export function registerBackupService(polpoDir: string, s: BackupService): void {
  services.get(resolve(polpoDir))?.stop();
  services.set(resolve(polpoDir), s);
}

/** The command Postgres runs for archive/restore: this very CLI by absolute path (Postgres has no `polpo` on its PATH). */
export function defaultPolpoCommand(execPath = process.execPath, script = process.argv[1]): string {
  if (!script || !/\.(c|m)?js$/.test(script)) return "polpo";
  const q = (x: string) => (/^[\w./+-]+$/.test(x) ? x : `"${x.replace(/(["\\$`])/g, "\\$1")}"`);
  return `${q(execPath)} ${q(resolve(script))}`;
}

/** recovery_target_time in a form Postgres' GUC parser accepts: "YYYY-MM-DD HH:MM:SS.mmm+00". */
export function pgTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace("Z", "+00");
}
