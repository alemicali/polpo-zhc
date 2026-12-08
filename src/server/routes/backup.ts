/**
 * Backup: off-host backups of the instance to an S3-compatible bucket (docs/backup.md).
 *
 *   GET  /api/v1/backup/status      settings (vault references only), binaries, credentials (never a key), runs, ages, alerts, pg_stat_archiver
 *   PUT  /api/v1/backup/config      settings.backup (merged over the current one, validated)
 *   POST /api/v1/backup/run         { kind: files | database | all, wait? } — a run now (in the background unless wait)
 *   POST /api/v1/backup/verify      restic check --read-data-subset=1% (and wal-g backup-list with pitr)
 *   GET  /api/v1/backup/snapshots   the restic snapshots (files, dumps) and the WAL-G base backups
 *   POST /api/v1/backup/test        connect to the bucket (restic cat config)
 *   GET  /api/v1/backup/history     the latest runs
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { Cron } from "croner";
import { backupSettingsProblems, normalizeBackupSettings, type BackupSettings } from "@polpo-ai/core";
import { BackupError, type BackupService } from "../../backup/service.js";

export interface BackupRouteDeps {
  service: () => BackupService | undefined;
  /** Save settings.backup in polpo.json and reload the configuration (undefined: remove it). */
  save: (backup: BackupSettings | undefined) => Promise<void>;
}

// ── Schemas (OpenAPI) ─────────────────────────────────────────────────

const vaultRefSchema = z.object({
  owner: z.string().min(1).openapi({ description: "The agent that owns the vault entry" }),
  service: z.string().min(1).openapi({ description: "The entry's service name" }),
  field: z.string().optional().openapi({ description: "The credential's name in the entry (else the usual names: accessKeyId, secretAccessKey, password…)" }),
}).openapi("BackupVaultRef");
const resourcesSchema = z.object({
  lowPriority: z.boolean().openapi({ description: "nice 19 + ionice idle for restic, WAL-G base backups and pg_dump" }),
  memoryMaxMB: z.number().int().openapi({ description: "Memory cap of a run in MB (systemd scope MemoryMax; 0 = none)" }),
  minFreeMemoryMB: z.number().int().openapi({ description: "A scheduled run waits while available memory is under this (0 = never waits)" }),
  waitMaxMinutes: z.number().int().openapi({ description: "How long a scheduled run waits (memory, another instance's backup) before it is skipped" }),
});
const keepSchema = z.object({ daily: z.number().int(), weekly: z.number().int(), monthly: z.number().int() });
const settingsShape = {
  enabled: z.boolean(),
  provider: z.enum(["r2", "ovh", "s3"]),
  endpoint: z.string().optional(), region: z.string().optional(), accountId: z.string().optional(),
  bucket: z.string(), prefix: z.string().optional(),
  accessKeyRef: vaultRefSchema.optional(), secretKeyRef: vaultRefSchema.optional(), resticPasswordRef: vaultRefSchema.optional(),
  files: z.object({ schedule: z.string(), excludes: z.array(z.string()), keep: keepSchema }),
  database: z.object({ mode: z.enum(["pitr", "dump", "off"]), baseBackupSchedule: z.string(), retainBaseBackups: z.number().int(), dumpSchedule: z.string(), pgData: z.string().optional() }),
  alerts: z.object({ maxAgeHours: z.number().int() }),
  resources: resourcesSchema,
};
const settingsSchema = z.object(settingsShape).openapi("BackupSettings");
const patchSchema = z.object({
  enabled: z.boolean().optional(),
  provider: z.enum(["r2", "ovh", "s3"]).optional(),
  endpoint: z.string().nullable().optional(), region: z.string().nullable().optional(), accountId: z.string().nullable().optional(),
  bucket: z.string().optional(), prefix: z.string().nullable().optional(),
  accessKeyRef: vaultRefSchema.nullable().optional(), secretKeyRef: vaultRefSchema.nullable().optional(), resticPasswordRef: vaultRefSchema.nullable().optional(),
  files: z.object({ schedule: z.string().optional(), excludes: z.array(z.string()).optional(), keep: keepSchema.partial().optional() }).optional(),
  database: z.object({
    mode: z.enum(["pitr", "dump", "off"]).optional(), baseBackupSchedule: z.string().optional(), retainBaseBackups: z.number().int().optional(),
    dumpSchedule: z.string().optional(), pgData: z.string().nullable().optional(),
  }).optional(),
  alerts: z.object({ maxAgeHours: z.number().int().optional() }).optional(),
  resources: resourcesSchema.partial().optional(),
  remove: z.boolean().optional().openapi({ description: "true: remove settings.backup altogether (the bucket's data stays)" }),
}).openapi("BackupConfigPatch");
const runSchema = z.object({
  id: z.string(), kind: z.enum(["files", "database", "verify", "test"]), mode: z.enum(["pitr", "dump"]).optional(), trigger: z.enum(["schedule", "manual", "cli"]),
  startedAt: z.string(), durationMs: z.number(), ok: z.boolean(), bytesAdded: z.number().optional(), snapshotId: z.string().optional(), backupName: z.string().optional(),
  detail: z.string().optional(), error: z.string().optional(),
}).openapi("BackupRun");
const binarySchema = z.object({ bin: z.string(), path: z.string().optional(), found: z.boolean(), envVar: z.string() });
const credentialSchema = z.object({ ref: z.string().optional(), ok: z.boolean(), source: z.enum(["vault", "env"]).optional(), detail: z.string() });
const statusSchema = z.object({
  configured: z.boolean(), enabled: z.boolean(), config: settingsSchema.optional(),
  repository: z.string().optional(), walgPrefix: z.string().optional(), endpoint: z.string().optional(), region: z.string().optional(),
  binaries: z.object({ restic: binarySchema, walg: binarySchema, pgDump: binarySchema }),
  credentials: z.object({ accessKey: credentialSchema, secretKey: credentialSchema, resticPassword: credentialSchema }),
  running: z.array(z.object({ kind: z.string(), startedAt: z.string(), trigger: z.string(), waiting: z.enum(["memory", "host"]).optional().openapi({ description: "Queued for free memory or for another instance's backup on this host" }) })),
  lastRuns: z.array(runSchema),
  last: z.object({ files: runSchema.optional(), database: runSchema.optional(), verify: runSchema.optional() }),
  ages: z.array(z.object({ kind: z.enum(["files", "database"]), lastOkAt: z.string().optional(), ageHours: z.number().optional(), stale: z.boolean() })),
  alerts: z.array(z.object({ reason: z.enum(["failed", "stale", "missing-binary", "credentials"]), kind: z.string(), message: z.string() })),
  nextRuns: z.object({ files: z.string().optional(), database: z.string().optional() }),
  archiver: z.record(z.string(), z.unknown()).optional().openapi({ description: "pitr: pg_stat_archiver (archived_count, last_archived_wal, failed_count…) or { error }" }),
  problems: z.array(z.string()),
  postgresConf: z.array(z.string()).optional().openapi({ description: "pitr: the postgresql.conf lines that archive WAL through Polpo" }),
}).openapi("BackupStatus");
const snapshotSchema = z.object({ id: z.string(), shortId: z.string(), time: z.string(), tags: z.array(z.string()), paths: z.array(z.string()), hostname: z.string().optional(), bytesAdded: z.number().optional() });
const baseBackupSchema = z.object({ name: z.string(), time: z.string().optional(), walFile: z.string().optional(), size: z.number().optional() });

const errorSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional(), details: z.array(z.string()).optional() });
const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const okOf = <T extends z.ZodTypeAny>(schema: T) => z.object({ ok: z.literal(true), data: schema });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ body: { content: { "application/json": { schema } } } });
const failures = {
  400: json(errorSchema, "Invalid request"), 409: json(errorSchema, "Not set up, credentials missing, or a run of that kind is already running"),
  502: json(errorSchema, "restic / WAL-G failed (the message has their last lines, never a key)"), 503: json(errorSchema, "A binary is missing or Polpo is not initialized"),
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each route's own response union
async function guard(c: any, fn: () => Promise<Response> | Response): Promise<any> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BackupError) return c.json({ ok: false, error: err.message, code: err.code }, err.status);
    throw err;
  }
}

/** A cron croner accepts. */
export function cronProblem(expr: string, where: string): string | undefined {
  try {
    new Cron(expr, { paused: true }).stop();
    return undefined;
  } catch (err) {
    return `${where}: ${(err as Error).message}`;
  }
}

type Patch = z.infer<typeof patchSchema>;

/** The new settings.backup: the patch over the current one (null clears a field), then defaults. */
export function mergeBackupPatch(current: BackupSettings | undefined, patch: Patch): Record<string, unknown> {
  const base: Record<string, unknown> = current ? structuredClone(current) as unknown as Record<string, unknown> : {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === "remove" || v === undefined) continue;
    if (v === null) { delete base[k]; continue; }
    if (k === "files" || k === "database" || k === "alerts" || k === "resources") {
      const prev = (base[k] && typeof base[k] === "object" ? base[k] : {}) as Record<string, unknown>;
      const next: Record<string, unknown> = { ...prev };
      for (const [kk, vv] of Object.entries(v as Record<string, unknown>)) {
        if (vv === null) delete next[kk];
        else if (vv !== undefined) next[kk] = kk === "keep" ? { ...(prev.keep as object ?? {}), ...(vv as object) } : vv;
      }
      base[k] = next;
    } else base[k] = v;
  }
  return base;
}

export function backupRoutes(deps: BackupRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  const need = () => {
    const s = deps.service();
    if (!s) throw new BackupError("Polpo is not initialized", 503, "UNAVAILABLE");
    return s;
  };

  app.openapi(createRoute({
    method: "get", path: "/status", tags: ["Backup"], summary: "Backup status",
    description: "settings.backup (vault references only, never a key), the bucket's endpoint and restic repository, whether restic / wal-g / pg_dump are installed, "
      + "whether each credential resolves, runs in progress, the latest runs, the newest successful snapshot and base backup and their age, alerts (failed, stale, "
      + "missing binary), the next scheduled runs and, with pitr, pg_stat_archiver.",
    request: { query: z.object({ archiver: z.string().optional().openapi({ description: "0: skip the pg_stat_archiver query" }) }) },
    responses: { 200: json(okOf(statusSchema), "Status"), 503: failures[503] },
  }), (c) => guard(c, async () => {
    const s = need();
    const st = await s.status({ archiver: c.req.valid("query").archiver !== "0" });
    return c.json({ ok: true as const, data: { ...st, ...(st.config?.database.mode === "pitr" ? { postgresConf: s.postgresConf() } : {}) } }, 200);
  }));

  app.openapi(createRoute({
    method: "put", path: "/config", tags: ["Backup"], summary: "Change the backup settings",
    description: "Merge the fields given over settings.backup (null clears a field; remove: true removes the whole section), validate (provider, bucket, endpoint, "
      + "vault references for the access key, the secret key and restic's password — never the keys themselves — cron schedules, retention, alerts), save it in "
      + "polpo.json and reschedule.",
    request: body(patchSchema),
    responses: { 200: json(okOf(z.object({ config: settingsSchema.nullable() })), "The saved settings"), ...failures },
  }), (c) => guard(c, async () => {
    const s = need();
    const patch = c.req.valid("json");
    if (patch.remove) {
      await deps.save(undefined);
      s.reload();
      return c.json({ ok: true as const, data: { config: null } }, 200);
    }
    const merged = mergeBackupPatch(s.config(), patch);
    const problems = backupSettingsProblems(merged);
    const n = normalizeBackupSettings(merged);
    if (n) {
      for (const [expr, where] of [[n.files.schedule, "files.schedule"], [n.database.baseBackupSchedule, "database.baseBackupSchedule"], [n.database.dumpSchedule, "database.dumpSchedule"]] as const) {
        const p = cronProblem(expr, where);
        if (p) problems.push(p);
      }
    }
    if (problems.length || !n) return c.json({ ok: false as const, error: `Invalid backup settings: ${problems.join("; ")}`, code: "INVALID", details: problems }, 400);
    await deps.save(n);
    s.reload();
    return c.json({ ok: true as const, data: { config: s.config() ?? n } }, 200);
  }));

  app.openapi(createRoute({
    method: "post", path: "/run", tags: ["Backup"], summary: "Back up now",
    description: "Run a backup now: files (restic, then forget --prune with the retention policy), database (a WAL-G base backup with pitr, a pg_dump with dump) or all. "
      + "It runs in the background (follow it with GET /status); wait: true answers with the runs when they end.",
    request: body(z.object({ kind: z.enum(["files", "database", "all"]).default("all"), wait: z.boolean().optional() })),
    responses: {
      200: json(okOf(z.object({ runs: z.array(runSchema) })), "The runs (wait: true)"),
      202: json(okOf(z.object({ started: z.array(z.string()) })), "Started in the background"),
      ...failures,
    },
  }), (c) => guard(c, async () => {
    const { kind, wait } = c.req.valid("json");
    const s = need();
    if (wait) return c.json({ ok: true as const, data: { runs: await s.run(kind, "manual") } }, 200);
    return c.json({ ok: true as const, data: s.start(kind, "manual") }, 202);
  }));

  app.openapi(createRoute({
    method: "post", path: "/verify", tags: ["Backup"], summary: "Verify the backups",
    description: "restic check --read-data-subset=1% (reads 1% of the repository's data back) and, with pitr, wal-g backup-list. Recorded as a verify run; a failure alerts.",
    responses: {
      200: json(okOf(runSchema.extend({
        restic: z.object({ ok: z.boolean(), output: z.string() }).optional(),
        walg: z.object({ ok: z.boolean(), backups: z.number(), output: z.string().optional() }).optional(),
      })), "The verify run"),
      ...failures,
    },
  }), (c) => guard(c, async () => c.json({ ok: true as const, data: await need().verify("manual") }, 200)));

  app.openapi(createRoute({
    method: "get", path: "/snapshots", tags: ["Backup"], summary: "Snapshots and base backups",
    description: "The restic snapshots of the files and of the database dumps, newest first, and with pitr the WAL-G base backups.",
    responses: {
      200: json(okOf(z.object({ files: z.array(snapshotSchema), database: z.array(snapshotSchema), baseBackups: z.array(baseBackupSchema).optional(), errors: z.array(z.string()) })), "Snapshots"),
      ...failures,
    },
  }), (c) => guard(c, async () => c.json({ ok: true as const, data: await need().snapshots() }, 200)));

  app.openapi(createRoute({
    method: "post", path: "/test", tags: ["Backup"], summary: "Test the bucket",
    description: "Resolve the keys from the vault and connect to the bucket with restic (cat config): the repository exists, is missing (the first run creates it) or the bucket refused. With pitr, wal-g backup-list too.",
    responses: {
      200: json(okOf(z.object({ ok: z.boolean(), repository: z.enum(["exists", "missing"]), detail: z.string(), walg: z.object({ ok: z.boolean(), backups: z.number(), detail: z.string().optional() }).optional() })), "The test"),
      ...failures,
    },
  }), (c) => guard(c, async () => c.json({ ok: true as const, data: await need().test() }, 200)));

  app.openapi(createRoute({
    method: "get", path: "/history", tags: ["Backup"], summary: "Backup runs",
    description: "The latest backup runs (files, database, verify, test), newest first.",
    request: { query: z.object({ limit: z.string().optional() }) },
    responses: { 200: json(okOf(z.array(runSchema)), "Runs"), 503: failures[503] },
  }), (c) => guard(c, () => {
    const limit = Math.max(1, Math.min(200, Number(c.req.valid("query").limit ?? 50) || 50));
    return c.json({ ok: true as const, data: need().history.list(limit) }, 200);
  }));

  return app;
}
