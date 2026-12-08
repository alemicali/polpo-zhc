/**
 * Backup: off-host backups of the instance (restic for files, WAL-G PITR or pg_dump for Postgres) to
 * an S3-compatible bucket — status, settings, runs, snapshots. The card (polpo_backup_show,
 * backup-cards.ts) shows the same status.
 *
 * Scopes (toolset settings): the status and the snapshots need read; changing the settings and
 * running, verifying or testing need admin. Keys are never given here: the settings name vault
 * entries ({ owner, service, field? }) a person filled in the dashboard.
 */
import { z } from "zod";
import { READ, UPDATE, apiError, apiGet, apiSend, dashboardLink, fail, formatBytes, looseObject, ok, type McpDeps, type Register } from "./kit.js";

type Run = { id: string; kind: string; mode?: string; trigger: string; startedAt: string; durationMs: number; ok: boolean; bytesAdded?: number; snapshotId?: string; backupName?: string; detail?: string; error?: string };
type Cred = { ref?: string; ok: boolean; source?: string; detail: string };
type Status = {
  configured: boolean; enabled: boolean; config?: Record<string, unknown> & { provider: string; bucket: string; prefix?: string; database: { mode: string }; files: { schedule: string }; resources?: { lowPriority: boolean; memoryMaxMB: number; minFreeMemoryMB: number; waitMaxMinutes: number } };
  repository?: string; walgPrefix?: string; endpoint?: string; region?: string;
  binaries: Record<string, { bin: string; found: boolean; envVar: string }>;
  credentials: Record<string, Cred>;
  running: Array<{ kind: string; startedAt: string; waiting?: string }>;
  lastRuns: Run[]; last: { files?: Run; database?: Run; verify?: Run };
  ages: Array<{ kind: string; lastOkAt?: string; ageHours?: number; stale: boolean }>;
  alerts: Array<{ reason: string; kind: string; message: string }>;
  nextRuns: { files?: string; database?: string };
  archiver?: Record<string, unknown>; problems: string[]; postgresConf?: string[];
};

const at = (iso?: string) => (iso ? iso.slice(0, 16).replace("T", " ") : "");
export const backupRunLine = (r: Run) => `- ${r.id} ${at(r.startedAt)} ${r.kind}${r.mode ? ` (${r.mode})` : ""} · ${r.trigger} · ${r.ok ? "ok" : "FAILED"} · ${Math.round(r.durationMs / 1000)}s`
  + (r.snapshotId ? ` · snapshot ${r.snapshotId.slice(0, 8)}` : "") + (r.backupName ? ` · ${r.backupName}` : "")
  + (r.bytesAdded !== undefined ? ` · +${formatBytes(r.bytesAdded)}` : "") + (r.error ? ` · ${r.error}` : r.detail ? ` · ${r.detail}` : "");

/** The status in words (the tool's text and the card's text form). */
export function backupStatusText(s: Status, setupUrl: string): string {
  if (!s.configured) return `Backups are not set up. Set them up in Settings → Backup: ${setupUrl}`;
  const c = s.config!;
  return [
    `${s.enabled ? "enabled" : "DISABLED"} · ${c.provider} · bucket ${c.bucket}${c.prefix ? `/${c.prefix}` : ""} · ${s.endpoint ?? ""} (${s.region ?? ""})`,
    `files: restic ${s.repository} · schedule ${c.files.schedule}${s.nextRuns.files ? ` (next ${at(s.nextRuns.files)})` : ""}`,
    `database: ${c.database.mode}${c.database.mode === "pitr" ? ` (WAL-G ${s.walgPrefix})` : ""}${s.nextRuns.database ? ` · next ${at(s.nextRuns.database)}` : ""}`,
    ...(c.resources ? [`resources: ${c.resources.lowPriority ? "low priority" : "normal priority"} · memory cap ${c.resources.memoryMaxMB ? `${c.resources.memoryMaxMB} MB` : "none"} · scheduled runs wait for ${c.resources.minFreeMemoryMB} MB free (up to ${c.resources.waitMaxMinutes} min)`] : []),
    `binaries: ${Object.entries(s.binaries).map(([k, b]) => `${k} ${b.found ? "ok" : `MISSING (${b.envVar})`}`).join(", ")}`,
    `keys: ${Object.entries(s.credentials).map(([k, v]) => `${k} ${v.ok ? `ok (${v.detail})` : `NOT OK (${v.detail})`}`).join("; ")}`,
    ...s.ages.map((a) => `newest ${a.kind} backup: ${a.lastOkAt ? `${at(a.lastOkAt)} (${a.ageHours} h ago${a.stale ? ", STALE" : ""})` : "none yet"}`),
    ...(s.archiver ? [`pg_stat_archiver: ${JSON.stringify(s.archiver)}`] : []),
    ...(s.running.length ? [`running: ${s.running.map((r) => `${r.kind} since ${at(r.startedAt)}${r.waiting ? ` (waiting for ${r.waiting === "memory" ? "free memory" : "another instance's backup"})` : ""}`).join(", ")}`] : []),
    ...(s.alerts.length ? [`ALERTS: ${s.alerts.map((a) => a.message).join("; ")}`] : []),
    ...(s.lastRuns.length ? ["latest runs:", ...s.lastRuns.slice(0, 5).map(backupRunLine)] : ["no runs yet"]),
    ...(s.postgresConf ? [`postgresql.conf: ${s.postgresConf.join(" · ")}`] : []),
  ].join("\n");
}

const refParam = (what: string) => z.object({
  owner: z.string().min(1).describe("The agent that owns the vault entry"),
  service: z.string().min(1).describe("The entry's service name"),
  field: z.string().optional().describe("The credential's name in the entry (default: the usual names)"),
}).nullable().optional().describe(`${what}: a vault entry (never the key itself); null clears it`);

export function registerBackupTools(tool: Register, deps: McpDeps): void {
  const setup = () => dashboardLink(deps, "/config?section=backup");

  tool("settings", "polpo_backup_status", {
    title: "Backup status",
    description: "The instance's backups (files with restic, Postgres with WAL-G point-in-time recovery or pg_dump, to R2 / OVHcloud / S3): whether they are set up and enabled, "
      + "the bucket and repository, whether restic / wal-g / pg_dump are installed, whether the vault keys resolve (never the keys), the newest successful backups and their age, "
      + "alerts (failed, stale), the next scheduled runs, the latest runs and, with pitr, pg_stat_archiver. Show it as a card with polpo_backup_show.",
    inputSchema: {},
    outputSchema: { status: looseObject, setup_url: z.string() },
    annotations: READ,
  }, async () => {
    const r = await apiGet(deps, "/backup/status");
    if (!r.ok) return apiError(r, "Reading the backup status");
    const s = r.data as Status;
    return ok(backupStatusText(s, setup()), { status: s as unknown as Record<string, unknown>, setup_url: setup() });
  });

  tool("settings", "polpo_backup_configure", {
    title: "Configure backups",
    description: "Set up or change the instance's backups (settings.backup): the provider (r2: Cloudflare R2 with its account id; ovh: OVHcloud Object Storage with its region, e.g. gra; "
      + "s3: any endpoint and region), the bucket and a prefix, vault entries for the access key, the secret key and restic's repository password (a person adds the keys in an "
      + "agent's Credentials in the dashboard: never pass keys here), the files schedule, excludes and retention, the database mode (pitr needs pg_data, the cluster's data "
      + "directory; dump; off) and its schedule, the stale alert, how runs share the host (low priority, memory cap, wait for free memory), enabled. Only the fields given change. Needs the admin scope.",
    inputSchema: {
      enabled: z.boolean().optional().describe("Run the schedules (true) or not"),
      provider: z.enum(["r2", "ovh", "s3"]).optional().describe("r2: Cloudflare R2; ovh: OVHcloud Object Storage; s3: any S3-compatible endpoint"),
      account_id: z.string().optional().describe("r2: the Cloudflare account id (32 hex characters)"),
      region: z.string().optional().describe("ovh: gra, sbg, de, uk, waw, bhs…; s3: the bucket's region; r2: auto"),
      endpoint: z.string().optional().describe("s3: https://…; r2 / ovh: derived from the account id / region unless given"),
      bucket: z.string().optional().describe("The bucket"),
      prefix: z.string().optional().describe("A folder inside the bucket (several instances may share one bucket)"),
      access_key_ref: refParam("The S3 access key id"),
      secret_key_ref: refParam("The S3 secret access key"),
      restic_password_ref: refParam("restic's repository password (the repository is encrypted with it)"),
      files_schedule: z.string().optional().describe("Cron of the files backup (default \"0 3 * * *\")"),
      excludes: z.array(z.string()).optional().describe("restic exclude patterns: replaces the list (default logs/**, cache/**, **/*.tmp, tmp/**, node_modules/**)"),
      keep_daily: z.number().int().min(0).optional().describe("Daily snapshots kept (default 14)"),
      keep_weekly: z.number().int().min(0).optional().describe("Weekly snapshots kept (default 8)"),
      keep_monthly: z.number().int().min(0).optional().describe("Monthly snapshots kept (default 6)"),
      database_mode: z.enum(["pitr", "dump", "off"]).optional().describe("pitr: WAL-G base backups + WAL archiving; dump: pg_dump into restic; off"),
      base_backup_schedule: z.string().optional().describe("pitr: cron of the base backups (default \"30 2 * * *\")"),
      retain_base_backups: z.number().int().min(1).optional().describe("pitr: full base backups kept (default 14)"),
      dump_schedule: z.string().optional().describe("dump: cron of pg_dump (default \"30 2 * * *\")"),
      pg_data: z.string().optional().describe("pitr: the Postgres data directory (PGDATA) on this server"),
      max_age_hours: z.number().int().min(1).optional().describe("Alert when the newest successful backup is older (default 26)"),
      low_priority: z.boolean().optional().describe("Run restic / WAL-G base backups / pg_dump at the lowest CPU and disk priority (nice 19, ionice idle; default true)"),
      memory_max_mb: z.number().int().min(0).optional().describe("Memory cap of a run in MB: over it only the backup stops (0 = none; default 768)"),
      min_free_memory_mb: z.number().int().min(0).optional().describe("A scheduled run waits while the host's available memory is under this (0 = never; default 1200)"),
      wait_max_minutes: z.number().int().min(0).optional().describe("How long a scheduled run waits (memory, another instance's backup) before it is skipped (default 120)"),
    },
    outputSchema: { config: looseObject.nullable(), setup_url: z.string() },
    annotations: UPDATE,
  }, async (a) => {
    const body: Record<string, unknown> = {};
    const copy: Array<[keyof typeof a, string]> = [["enabled", "enabled"], ["provider", "provider"], ["account_id", "accountId"], ["region", "region"], ["endpoint", "endpoint"],
      ["bucket", "bucket"], ["prefix", "prefix"], ["access_key_ref", "accessKeyRef"], ["secret_key_ref", "secretKeyRef"], ["restic_password_ref", "resticPasswordRef"]];
    for (const [from, to] of copy) if (a[from] !== undefined) body[to] = a[from];
    const files: Record<string, unknown> = {};
    if (a.files_schedule !== undefined) files.schedule = a.files_schedule;
    if (a.excludes !== undefined) files.excludes = a.excludes;
    const keep: Record<string, number> = {};
    if (a.keep_daily !== undefined) keep.daily = a.keep_daily;
    if (a.keep_weekly !== undefined) keep.weekly = a.keep_weekly;
    if (a.keep_monthly !== undefined) keep.monthly = a.keep_monthly;
    if (Object.keys(keep).length) files.keep = keep;
    if (Object.keys(files).length) body.files = files;
    const database: Record<string, unknown> = {};
    if (a.database_mode !== undefined) database.mode = a.database_mode;
    if (a.base_backup_schedule !== undefined) database.baseBackupSchedule = a.base_backup_schedule;
    if (a.retain_base_backups !== undefined) database.retainBaseBackups = a.retain_base_backups;
    if (a.dump_schedule !== undefined) database.dumpSchedule = a.dump_schedule;
    if (a.pg_data !== undefined) database.pgData = a.pg_data;
    if (Object.keys(database).length) body.database = database;
    if (a.max_age_hours !== undefined) body.alerts = { maxAgeHours: a.max_age_hours };
    const resources: Record<string, unknown> = {};
    if (a.low_priority !== undefined) resources.lowPriority = a.low_priority;
    if (a.memory_max_mb !== undefined) resources.memoryMaxMB = a.memory_max_mb;
    if (a.min_free_memory_mb !== undefined) resources.minFreeMemoryMB = a.min_free_memory_mb;
    if (a.wait_max_minutes !== undefined) resources.waitMaxMinutes = a.wait_max_minutes;
    if (Object.keys(resources).length) body.resources = resources;
    if (!Object.keys(body).length) return fail("Nothing to change: give at least one field (polpo_backup_status shows the current settings).");
    const r = await apiSend(deps, "PUT", "/backup/config", body);
    if (!r.ok) return apiError(r, "Saving the backup settings", `Missing keys go in an agent's Credentials, then reference the entry: ${setup()}`);
    const cfg = (r.data as { config: Record<string, unknown> | null }).config;
    return ok(`Saved: ${Object.keys(body).join(", ")}. Test the bucket with polpo_backup_run kind test; the status: polpo_backup_status.`, { config: cfg, setup_url: setup() });
  });

  tool("settings", "polpo_backup_run", {
    title: "Run a backup",
    description: "Back up now (files: restic then retention; database: a WAL-G base backup with pitr or a pg_dump; all), verify (restic check of 1% of the data, wal-g backup-list) "
      + "or test (connect to the bucket with the vault keys). Backups run in the background: follow them with polpo_backup_status. Needs the admin scope.",
    inputSchema: {
      kind: z.enum(["files", "database", "all", "verify", "test"]).describe("files, database, all (backups); verify; test (connection)"),
    },
    outputSchema: { started: z.array(z.string()).optional(), result: looseObject.optional() },
    annotations: { ...UPDATE, idempotentHint: false, openWorldHint: true },
  }, async ({ kind }) => {
    if (kind === "test") {
      const r = await apiSend(deps, "POST", "/backup/test");
      if (!r.ok) return apiError(r, "Testing the bucket", `Settings: ${setup()}`);
      const d = r.data as { ok: boolean; detail: string; walg?: { ok: boolean; backups: number; detail?: string } };
      return ok(`${d.ok ? "OK" : "FAILED"}: ${d.detail}${d.walg ? ` · wal-g: ${d.walg.ok ? `${d.walg.backups} base backups` : d.walg.detail}` : ""}`, { result: d as unknown as Record<string, unknown> });
    }
    if (kind === "verify") {
      const r = await apiSend(deps, "POST", "/backup/verify");
      if (!r.ok) return apiError(r, "Verifying the backups");
      const d = r.data as Run;
      return ok(`${d.ok ? "Verified" : "Verification FAILED"}: ${d.error ?? d.detail ?? ""}`, { result: d as unknown as Record<string, unknown> });
    }
    const r = await apiSend(deps, "POST", "/backup/run", { kind });
    if (!r.ok) return apiError(r, "Starting the backup", r.status === 409 && r.code === "NOT_CONFIGURED" ? `Set it up: ${setup()}` : undefined);
    const d = r.data as { started: string[] };
    return ok(`Started: ${d.started.join(", ")}. Follow it with polpo_backup_status.`, { started: d.started });
  });

  tool("settings", "polpo_backup_snapshots", {
    title: "Backup snapshots",
    description: "The restic snapshots (files and database dumps, newest first, with their id for a restore) and, with pitr, the WAL-G base backups. "
      + "Restores run on the server's command line: polpo backup restore-files --snapshot <id> --target <empty dir>, polpo backup restore-db --target-time <ISO> --pgdata <empty dir>.",
    inputSchema: { limit: z.number().int().min(1).max(100).optional().describe("Snapshots per list (default 20)") },
    outputSchema: { files: z.array(looseObject), database: z.array(looseObject), base_backups: z.array(looseObject).optional(), errors: z.array(z.string()) },
    annotations: READ,
  }, async ({ limit }) => {
    const r = await apiGet(deps, "/backup/snapshots");
    if (!r.ok) return apiError(r, "Listing the snapshots");
    const n = limit ?? 20;
    const d = r.data as { files: Array<{ shortId: string; time: string; bytesAdded?: number }>; database: Array<{ shortId: string; time: string }>; baseBackups?: Array<{ name: string; time?: string }>; errors: string[] };
    const files = d.files.slice(0, n);
    const database = d.database.slice(0, n);
    const base = d.baseBackups?.slice(0, n);
    return ok([
      `files (${d.files.length}): ${files.map((s) => `${s.shortId} ${at(s.time)}`).join(", ") || "none"}`,
      `database dumps (${d.database.length}): ${database.map((s) => `${s.shortId} ${at(s.time)}`).join(", ") || "none"}`,
      ...(base ? [`WAL-G base backups (${d.baseBackups!.length}): ${base.map((b) => `${b.name}${b.time ? ` ${at(b.time)}` : ""}`).join(", ") || "none"}`] : []),
      ...(d.errors.length ? [`errors: ${d.errors.join("; ")}`] : []),
    ].join("\n"), { files: files as unknown as Record<string, unknown>[], database: database as unknown as Record<string, unknown>[], ...(base ? { base_backups: base as unknown as Record<string, unknown>[] } : {}), errors: d.errors });
  });
}
