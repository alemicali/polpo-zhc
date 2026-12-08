/** Backups: off-host backups of the instance (restic for files, WAL-G PITR or pg_dump for Postgres) to an S3-compatible bucket. */

export type BackupProvider = "r2" | "ovh" | "s3";
export type BackupDatabaseMode = "pitr" | "dump" | "off";

/** A vault entry holding a key (never the key itself). */
export interface BackupVaultRef { owner: string; service: string; field?: string }

export interface BackupSettings {
  enabled: boolean;
  provider: BackupProvider;
  endpoint?: string;
  region?: string;
  /** r2: the Cloudflare account id. */
  accountId?: string;
  bucket: string;
  prefix?: string;
  accessKeyRef?: BackupVaultRef;
  secretKeyRef?: BackupVaultRef;
  resticPasswordRef?: BackupVaultRef;
  files: { schedule: string; excludes: string[]; keep: { daily: number; weekly: number; monthly: number } };
  database: { mode: BackupDatabaseMode; baseBackupSchedule: string; retainBaseBackups: number; dumpSchedule: string; pgData?: string };
  alerts: { maxAgeHours: number };
  /** How a run shares the host: lowest CPU / disk priority, a memory cap, and a scheduled run waits while memory is low. */
  resources: BackupResourceSettings;
}

export interface BackupResourceSettings {
  /** nice 19 + ionice idle. */
  lowPriority: boolean;
  /** Memory cap of a run in MB (0 = none). */
  memoryMaxMB: number;
  /** A scheduled run waits while available memory is under this, in MB (0 = never waits). */
  minFreeMemoryMB: number;
  /** How long a scheduled run waits (memory, another instance's backup) before it is skipped, in minutes. */
  waitMaxMinutes: number;
}

/** PUT /backup/config: the fields to change (null clears one; remove: true removes the section). */
export interface BackupConfigPatch {
  enabled?: boolean;
  provider?: BackupProvider;
  endpoint?: string | null;
  region?: string | null;
  accountId?: string | null;
  bucket?: string;
  prefix?: string | null;
  accessKeyRef?: BackupVaultRef | null;
  secretKeyRef?: BackupVaultRef | null;
  resticPasswordRef?: BackupVaultRef | null;
  files?: { schedule?: string; excludes?: string[]; keep?: { daily?: number; weekly?: number; monthly?: number } };
  database?: { mode?: BackupDatabaseMode; baseBackupSchedule?: string; retainBaseBackups?: number; dumpSchedule?: string; pgData?: string | null };
  alerts?: { maxAgeHours?: number };
  resources?: Partial<BackupResourceSettings>;
  remove?: boolean;
}

export type BackupRunKind = "files" | "database" | "verify" | "test";

export interface BackupRun {
  id: string;
  kind: BackupRunKind;
  mode?: BackupDatabaseMode;
  trigger: "schedule" | "manual" | "cli";
  startedAt: string;
  durationMs: number;
  ok: boolean;
  bytesAdded?: number;
  snapshotId?: string;
  backupName?: string;
  detail?: string;
  error?: string;
}

export interface BackupBinaryStatus { bin: string; path?: string; found: boolean; envVar: string }
export interface BackupCredentialStatus { ref?: string; ok: boolean; source?: "vault" | "env"; detail: string }

export interface BackupStatus {
  configured: boolean;
  enabled: boolean;
  config?: BackupSettings;
  repository?: string;
  walgPrefix?: string;
  endpoint?: string;
  region?: string;
  binaries: { restic: BackupBinaryStatus; walg: BackupBinaryStatus; pgDump: BackupBinaryStatus };
  credentials: { accessKey: BackupCredentialStatus; secretKey: BackupCredentialStatus; resticPassword: BackupCredentialStatus };
  /** waiting: the run is queued for free memory or for another instance's backup on the same host. */
  running: Array<{ kind: string; startedAt: string; trigger: string; waiting?: "memory" | "host" }>;
  lastRuns: BackupRun[];
  last: { files?: BackupRun; database?: BackupRun; verify?: BackupRun };
  ages: Array<{ kind: "files" | "database"; lastOkAt?: string; ageHours?: number; stale: boolean }>;
  alerts: Array<{ reason: string; kind: string; message: string }>;
  nextRuns: { files?: string; database?: string };
  /** pitr: pg_stat_archiver's row (or the error reading it). */
  archiver?: Record<string, unknown>;
  problems: string[];
  /** pitr: the postgresql.conf lines that archive WAL through Polpo. */
  postgresConf?: string[];
}

export interface BackupSnapshot { id: string; shortId: string; time: string; tags: string[]; paths: string[]; hostname?: string; bytesAdded?: number }
export interface BackupBaseBackup { name: string; time?: string; walFile?: string; size?: number }
export interface BackupSnapshots { files: BackupSnapshot[]; database: BackupSnapshot[]; baseBackups?: BackupBaseBackup[]; errors: string[] }

export interface BackupTestResult { ok: boolean; repository: "exists" | "missing"; detail: string; walg?: { ok: boolean; backups: number; detail?: string } }
export type BackupVerifyResult = BackupRun & { restic?: { ok: boolean; output: string }; walg?: { ok: boolean; backups: number; output?: string } };

/** "backup:run" (SSE): a backup, verify or test ended. */
export interface BackupRunEvent { id: string; kind: BackupRunKind; mode?: BackupDatabaseMode; trigger: string; ok: boolean; durationMs: number; snapshotId?: string; backupName?: string; bytesAdded?: number; error?: string }
/** "backup:alert" (SSE): a backup failed or the newest one is too old. */
export interface BackupAlertEvent { reason: "failed" | "stale"; kind: "files" | "database" | "verify"; message: string; lastOkAt?: string; ageHours?: number; maxAgeHours?: number; error?: string }
