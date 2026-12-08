/**
 * Instance backup (settings.backup): off-host backups of a Polpo instance to an S3-compatible
 * bucket — Cloudflare R2, OVHcloud Object Storage or any S3 endpoint.
 *
 * - Files: a restic repository at s3:<endpoint>/<bucket>/<prefix>/files (the project folder and
 *   .polpo, with excludes; restic forget --prune keeps daily / weekly / monthly snapshots).
 * - Database (Postgres): point-in-time recovery with WAL-G (s3://<bucket>/<prefix>/pg: base backups
 *   on a schedule, every WAL segment through archive_command = 'polpo backup wal-push %p'), or a
 *   pg_dump into the same restic repository ("dump"), or nothing ("off").
 *
 * Keys never live in polpo.json: the access key, the secret key and restic's repository password
 * are vault references ({ owner, service, field? }), resolved by Polpo when a run starts and given
 * to restic / WAL-G only through their environment.
 *
 * This module is pure (no Node APIs): the shape, the defaults, validation and the bucket layout.
 * The runs live in the server (src/backup).
 */

export type BackupProvider = "r2" | "ovh" | "s3";
export type BackupDatabaseMode = "pitr" | "dump" | "off";

/** A vault entry holding a backup credential; field: the credential's name in it (else the usual names). */
export interface BackupVaultRef {
  owner: string;
  service: string;
  field?: string;
}

export interface BackupKeepPolicy {
  daily: number;
  weekly: number;
  monthly: number;
}

export interface BackupFilesSettings {
  /** Cron (5 or 6 fields), default "0 3 * * *". */
  schedule: string;
  /** restic exclude patterns (relative to the project folder or anywhere: "*.tmp", "logs/**"). */
  excludes: string[];
  keep: BackupKeepPolicy;
}

export interface BackupDatabaseSettings {
  mode: BackupDatabaseMode;
  /** pitr: when WAL-G takes a base backup (default "30 2 * * *"). */
  baseBackupSchedule: string;
  /** pitr: full base backups kept (wal-g delete retain FULL n; default 14). */
  retainBaseBackups: number;
  /** dump: when pg_dump runs (default "30 2 * * *"). */
  dumpSchedule: string;
  /** pitr: the cluster's data directory (PGDATA) — wal-g backup-push reads it; required for pitr. */
  pgData?: string;
}

export interface BackupAlertSettings {
  /** Alert when the newest successful files / database backup is older than this (default 26). */
  maxAgeHours: number;
}

/**
 * How a backup shares the host with the agents: heavy runs (restic, WAL-G base backups, pg_dump) go
 * at the lowest CPU / disk priority inside a memory-capped scope, one at a time across all the
 * instances of the host, and a scheduled run waits while free memory is low.
 */
export interface BackupResourceSettings {
  /** nice 19 + ionice idle (default true). */
  lowPriority: boolean;
  /** Memory cap of a run in MB (systemd scope MemoryMax; 0 = none; default 768). Over it only the backup is stopped. */
  memoryMaxMB: number;
  /** A scheduled run waits while the host's available memory is under this, in MB (0 = never waits; default 1200). */
  minFreeMemoryMB: number;
  /** How long a scheduled run waits for memory or for another instance's backup before it is skipped, in minutes (default 120). */
  waitMaxMinutes: number;
}

export interface BackupSettings {
  enabled: boolean;
  provider: BackupProvider;
  /** s3: the endpoint (https://…); r2 / ovh: derived (an explicit one wins). */
  endpoint?: string;
  /** ovh: gra, sbg, de, uk, waw, bhs…; s3: the bucket's region; r2: "auto". */
  region?: string;
  /** r2: the Cloudflare account id (the endpoint is https://<accountId>.r2.cloudflarestorage.com). */
  accountId?: string;
  bucket: string;
  /** A folder inside the bucket (several instances may share one bucket). */
  prefix?: string;
  accessKeyRef?: BackupVaultRef;
  secretKeyRef?: BackupVaultRef;
  /** restic's repository password (the repository is encrypted with it: keep a copy somewhere safe). */
  resticPasswordRef?: BackupVaultRef;
  files: BackupFilesSettings;
  database: BackupDatabaseSettings;
  alerts: BackupAlertSettings;
  resources: BackupResourceSettings;
}

/** What a run backed up. */
export type BackupRunKind = "files" | "database" | "verify" | "test";

export interface BackupRun {
  id: string;
  kind: BackupRunKind;
  /** database: how (pitr base backup or dump). */
  mode?: "pitr" | "dump";
  trigger: "schedule" | "manual" | "cli";
  startedAt: string;
  durationMs: number;
  ok: boolean;
  /** files / dump: bytes restic added to the repository. */
  bytesAdded?: number;
  /** files / dump: the restic snapshot. */
  snapshotId?: string;
  /** pitr: the WAL-G base backup. */
  backupName?: string;
  /** Pruned snapshots / deleted base backups, verify's summary… */
  detail?: string;
  error?: string;
}

export const BACKUP_DEFAULT_EXCLUDES: readonly string[] = ["logs/**", "cache/**", "**/*.tmp", "tmp/**", "node_modules/**"];

export const BACKUP_DEFAULTS = {
  filesSchedule: "0 3 * * *",
  baseBackupSchedule: "30 2 * * *",
  dumpSchedule: "30 2 * * *",
  keep: { daily: 14, weekly: 8, monthly: 6 } as BackupKeepPolicy,
  retainBaseBackups: 14,
  maxAgeHours: 26,
  resources: { lowPriority: true, memoryMaxMB: 768, minFreeMemoryMB: 1200, waitMaxMinutes: 120 } as BackupResourceSettings,
} as const;

/** OVHcloud Object Storage regions with an S3 endpoint (s3.<region>.io.cloud.ovh.net). */
export const OVH_REGIONS: readonly string[] = ["gra", "sbg", "rbx", "de", "uk", "waw", "bhs", "eu-west-par", "eu-south-mil", "ca-east-tor", "ap-southeast-sgp", "ap-southeast-syd", "ap-south-mum"];

export const BACKUP_PROVIDERS: ReadonlyArray<{ id: BackupProvider; label: string; endpointHint: string }> = [
  { id: "r2", label: "Cloudflare R2", endpointHint: "https://<accountId>.r2.cloudflarestorage.com (region auto)" },
  { id: "ovh", label: "OVHcloud Object Storage", endpointHint: "https://s3.<region>.io.cloud.ovh.net (region gra, sbg, de…)" },
  { id: "s3", label: "S3-compatible (AWS, MinIO, Wasabi, B2…)", endpointHint: "the endpoint and the region of the bucket" },
];

/** The names a credential may have in a vault entry (any casing or separators), by role. */
export const BACKUP_CREDENTIAL_NAMES = {
  accessKey: ["accessKeyId", "access_key_id", "aws_access_key_id", "accessKey", "keyId", "key_id", "username", "user"],
  secretKey: ["secretAccessKey", "secret_access_key", "aws_secret_access_key", "secretKey", "secret", "password", "pass"],
  resticPassword: ["resticPassword", "restic_password", "repositoryPassword", "password", "passphrase", "secret", "key"],
} as const;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const int = (v: unknown, min: number, max: number): number | undefined =>
  (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined);

function vaultRef(v: unknown): BackupVaultRef | undefined {
  if (!isObj(v)) return undefined;
  const owner = str(v.owner);
  const service = str(v.service);
  // system sections ("$channels"…) are never referenceable
  if (!owner || !service || owner.startsWith("$")) return undefined;
  const field = str(v.field);
  return { owner, service, ...(field ? { field } : {}) };
}

/** A cron of 5 or 6 fields (croner checks it fully where it runs). */
export function looksLikeCron(v: unknown): v is string {
  return typeof v === "string" && /^\S+(\s+\S+){4,5}$/.test(v.trim());
}

/** The backup settings with their defaults; undefined when there is none (no bucket). Lenient: an invalid value falls back to its default. */
export function normalizeBackupSettings(raw: unknown): BackupSettings | undefined {
  if (!isObj(raw)) return undefined;
  const bucket = str(raw.bucket);
  if (!bucket) return undefined;
  const provider: BackupProvider = raw.provider === "r2" || raw.provider === "ovh" || raw.provider === "s3" ? raw.provider : "s3";
  const files = isObj(raw.files) ? raw.files : {};
  const keep = isObj(files.keep) ? files.keep : {};
  const db = isObj(raw.database) ? raw.database : {};
  const alerts = isObj(raw.alerts) ? raw.alerts : {};
  const res = isObj(raw.resources) ? raw.resources : {};
  const R = BACKUP_DEFAULTS.resources;
  const out: BackupSettings = {
    enabled: raw.enabled === true,
    provider,
    bucket,
    files: {
      schedule: looksLikeCron(files.schedule) ? files.schedule.trim() : BACKUP_DEFAULTS.filesSchedule,
      excludes: Array.isArray(files.excludes)
        ? files.excludes.filter((p): p is string => typeof p === "string" && !!p.trim()).map((p) => p.trim())
        : [...BACKUP_DEFAULT_EXCLUDES],
      keep: {
        daily: int(keep.daily, 0, 3650) ?? BACKUP_DEFAULTS.keep.daily,
        weekly: int(keep.weekly, 0, 520) ?? BACKUP_DEFAULTS.keep.weekly,
        monthly: int(keep.monthly, 0, 240) ?? BACKUP_DEFAULTS.keep.monthly,
      },
    },
    database: {
      mode: db.mode === "pitr" || db.mode === "dump" || db.mode === "off" ? db.mode : "off",
      baseBackupSchedule: looksLikeCron(db.baseBackupSchedule) ? db.baseBackupSchedule.trim() : BACKUP_DEFAULTS.baseBackupSchedule,
      retainBaseBackups: int(db.retainBaseBackups, 1, 1000) ?? BACKUP_DEFAULTS.retainBaseBackups,
      dumpSchedule: looksLikeCron(db.dumpSchedule) ? db.dumpSchedule.trim() : BACKUP_DEFAULTS.dumpSchedule,
      ...(str(db.pgData) ? { pgData: str(db.pgData) } : {}),
    },
    alerts: { maxAgeHours: int(alerts.maxAgeHours, 1, 24 * 90) ?? BACKUP_DEFAULTS.maxAgeHours },
    resources: {
      lowPriority: typeof res.lowPriority === "boolean" ? res.lowPriority : R.lowPriority,
      memoryMaxMB: int(res.memoryMaxMB, 0, 65536) ?? R.memoryMaxMB,
      minFreeMemoryMB: int(res.minFreeMemoryMB, 0, 65536) ?? R.minFreeMemoryMB,
      waitMaxMinutes: int(res.waitMaxMinutes, 0, 24 * 60) ?? R.waitMaxMinutes,
    },
  };
  for (const k of ["endpoint", "region", "accountId", "prefix"] as const) {
    const v = str(raw[k]);
    if (v) out[k] = k === "prefix" ? v.replace(/^\/+|\/+$/g, "") || undefined : v;
    if (out[k] === undefined) delete out[k];
  }
  for (const k of ["accessKeyRef", "secretKeyRef", "resticPasswordRef"] as const) {
    const r = vaultRef(raw[k]);
    if (r) out[k] = r;
  }
  return out;
}

/** What is wrong with backup settings, in words (empty: valid). Strict: used when they are saved. */
export function backupSettingsProblems(raw: unknown): string[] {
  const p: string[] = [];
  if (!isObj(raw)) return ["settings.backup must be an object"];
  if (raw.provider !== "r2" && raw.provider !== "ovh" && raw.provider !== "s3") p.push("provider must be r2, ovh or s3");
  if (!str(raw.bucket)) p.push("bucket is required");
  else if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(str(raw.bucket)!)) p.push("bucket: 3–63 lower-case letters, digits, dots and dashes");
  if (raw.prefix !== undefined && raw.prefix !== null && (typeof raw.prefix !== "string" || /\.\.|\\/.test(raw.prefix))) p.push("prefix: a folder name (no .. or backslashes)");
  const endpoint = str(raw.endpoint);
  if (endpoint) {
    try {
      const u = new URL(endpoint);
      if (u.protocol !== "https:" && u.protocol !== "http:") p.push("endpoint must be an http(s) URL");
    } catch { p.push("endpoint must be a URL (https://…)"); }
  }
  if (raw.provider === "r2" && !str(raw.accountId) && !endpoint) p.push("r2 needs the Cloudflare accountId (or an endpoint)");
  if (raw.provider === "r2" && str(raw.accountId) && !/^[a-f0-9]{32}$/i.test(str(raw.accountId)!)) p.push("accountId: the 32-character Cloudflare account id");
  if (raw.provider === "ovh" && !str(raw.region) && !endpoint) p.push("ovh needs the region (gra, sbg, de…) or an endpoint");
  if (raw.provider === "ovh" && str(raw.region) && !/^[a-z0-9-]{2,30}$/.test(str(raw.region)!)) p.push("region: an OVHcloud region such as gra, sbg or de");
  if (raw.provider === "s3" && !endpoint) p.push("s3 needs the endpoint (https://…)");
  for (const k of ["accessKeyRef", "secretKeyRef", "resticPasswordRef"] as const) {
    if (raw[k] === undefined || raw[k] === null) {
      if (raw.enabled === true) p.push(`${k} is required (a vault entry: { owner, service })`);
    } else if (!vaultRef(raw[k])) p.push(`${k} must be a vault entry { owner, service, field? }`);
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") p.push("enabled must be true or false");
  if (raw.files !== undefined) {
    if (!isObj(raw.files)) p.push("files must be an object");
    else {
      if (raw.files.schedule !== undefined && !looksLikeCron(raw.files.schedule)) p.push("files.schedule must be a cron (5 or 6 fields), e.g. \"0 3 * * *\"");
      if (raw.files.excludes !== undefined && (!Array.isArray(raw.files.excludes) || raw.files.excludes.some((x) => typeof x !== "string"))) p.push("files.excludes must be a list of patterns");
      if (raw.files.keep !== undefined) {
        const keep = raw.files.keep;
        if (!isObj(keep)) p.push("files.keep must be { daily, weekly, monthly }");
        else for (const [k, max] of [["daily", 3650], ["weekly", 520], ["monthly", 240]] as const) {
          if (keep[k] !== undefined && int(keep[k], 0, max) === undefined) p.push(`files.keep.${k} must be a whole number from 0 to ${max}`);
        }
      }
    }
  }
  if (raw.database !== undefined) {
    const db = raw.database;
    if (!isObj(db)) p.push("database must be an object");
    else {
      if (db.mode !== undefined && db.mode !== "pitr" && db.mode !== "dump" && db.mode !== "off") p.push("database.mode must be pitr, dump or off");
      for (const k of ["baseBackupSchedule", "dumpSchedule"] as const) {
        if (db[k] !== undefined && !looksLikeCron(db[k])) p.push(`database.${k} must be a cron (5 or 6 fields)`);
      }
      if (db.retainBaseBackups !== undefined && int(db.retainBaseBackups, 1, 1000) === undefined) p.push("database.retainBaseBackups must be a whole number from 1 to 1000");
      if (db.pgData !== undefined && db.pgData !== null && (typeof db.pgData !== "string" || !db.pgData.trim().startsWith("/"))) p.push("database.pgData must be an absolute path");
      if (db.mode === "pitr" && !str(db.pgData)) p.push("database.pgData (the cluster's data directory) is required for pitr");
    }
  }
  if (raw.alerts !== undefined) {
    if (!isObj(raw.alerts) || (raw.alerts.maxAgeHours !== undefined && int(raw.alerts.maxAgeHours, 1, 24 * 90) === undefined)) {
      p.push("alerts.maxAgeHours must be a whole number of hours from 1 to 2160");
    }
  }
  if (raw.resources !== undefined) {
    const r = raw.resources;
    if (!isObj(r)) p.push("resources must be an object");
    else {
      if (r.lowPriority !== undefined && typeof r.lowPriority !== "boolean") p.push("resources.lowPriority must be true or false");
      if (r.memoryMaxMB !== undefined && r.memoryMaxMB !== 0 && int(r.memoryMaxMB, 128, 65536) === undefined) p.push("resources.memoryMaxMB must be 0 (no cap) or a whole number of MB from 128 to 65536");
      if (r.minFreeMemoryMB !== undefined && int(r.minFreeMemoryMB, 0, 65536) === undefined) p.push("resources.minFreeMemoryMB must be a whole number of MB from 0 to 65536");
      if (r.waitMaxMinutes !== undefined && int(r.waitMaxMinutes, 0, 1440) === undefined) p.push("resources.waitMaxMinutes must be a whole number of minutes from 0 to 1440");
    }
  }
  return p;
}

/** The bucket's endpoint and region for a provider. */
export function backupEndpoint(s: Pick<BackupSettings, "provider" | "endpoint" | "region" | "accountId">): { endpoint: string; region: string } {
  const explicit = s.endpoint?.trim().replace(/\/+$/, "");
  if (s.provider === "r2") {
    return { endpoint: explicit || `https://${s.accountId ?? "ACCOUNT_ID"}.r2.cloudflarestorage.com`, region: s.region?.trim() || "auto" };
  }
  if (s.provider === "ovh") {
    const region = s.region?.trim() || "gra";
    return { endpoint: explicit || `https://s3.${region}.io.cloud.ovh.net`, region };
  }
  return { endpoint: explicit || "https://s3.amazonaws.com", region: s.region?.trim() || "us-east-1" };
}

const joinKey = (...parts: Array<string | undefined>) => parts.map((p) => (p ?? "").replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");

/** restic's repository: s3:<endpoint>/<bucket>/<prefix>/files. */
export function backupResticRepository(s: Pick<BackupSettings, "provider" | "endpoint" | "region" | "accountId" | "bucket" | "prefix">): string {
  return `s3:${backupEndpoint(s).endpoint}/${joinKey(s.bucket, s.prefix, "files")}`;
}

/** WAL-G's storage prefix: s3://<bucket>/<prefix>/pg. */
export function backupWalgPrefix(s: Pick<BackupSettings, "bucket" | "prefix">): string {
  return `s3://${joinKey(s.bucket, s.prefix, "pg")}`;
}

/** The newest successful run of a kind (files, database), from newest-first runs. */
export function lastSuccessfulRun(runs: BackupRun[], kind: "files" | "database"): BackupRun | undefined {
  return runs.find((r) => r.kind === kind && r.ok);
}

/**
 * How stale the backups are: for each kind the instance backs up, the age of the newest successful
 * run in hours (undefined: none yet) and whether it is over alerts.maxAgeHours.
 */
export function backupAges(s: BackupSettings, runs: BackupRun[], now = Date.now()): Array<{ kind: "files" | "database"; lastOkAt?: string; ageHours?: number; stale: boolean }> {
  const kinds: Array<"files" | "database"> = s.database.mode === "off" ? ["files"] : ["files", "database"];
  return kinds.map((kind) => {
    const last = lastSuccessfulRun(runs, kind);
    if (!last) return { kind, stale: false };
    const end = Date.parse(last.startedAt) + last.durationMs;
    const ageHours = Math.max(0, (now - end) / 3_600_000);
    return { kind, lastOkAt: new Date(end).toISOString(), ageHours: Math.round(ageHours * 10) / 10, stale: ageHours > s.alerts.maxAgeHours };
  });
}
