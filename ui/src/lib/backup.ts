/**
 * Backups in the dashboard: the Settings form ↔ settings.backup (PUT /backup/config). Keys are never
 * in the form: three vault references (access key, secret key, restic's repository password).
 */
import type { BackupConfigPatch, BackupDatabaseMode, BackupProvider, BackupSettings, BackupVaultRef } from "@polpo-ai/react";
import type { VaultRef } from "@/lib/vault-ref";

export const BACKUP_PROVIDER_PRESETS: Array<{ id: BackupProvider; label: string; hint: string }> = [
  { id: "r2", label: "Cloudflare R2", hint: "https://<account id>.r2.cloudflarestorage.com · region auto" },
  { id: "ovh", label: "OVHcloud Object Storage", hint: "https://s3.<region>.io.cloud.ovh.net" },
  { id: "s3", label: "S3-compatible (AWS, MinIO, …)", hint: "any endpoint and region" },
];

export const OVH_REGION_CHOICES = ["gra", "sbg", "rbx", "de", "uk", "waw", "bhs"];

export const DEFAULT_BACKUP_EXCLUDES = ["logs/**", "cache/**", "**/*.tmp", "tmp/**", "node_modules/**"];

export interface BackupForm {
  enabled: boolean;
  provider: BackupProvider;
  accountId: string;
  region: string;
  endpoint: string;
  bucket: string;
  prefix: string;
  accessKeyRef: VaultRef | null;
  secretKeyRef: VaultRef | null;
  resticPasswordRef: VaultRef | null;
  /** The field each reference names in its entry (kept as saved; empty: the usual names). */
  fields: { accessKey?: string; secretKey?: string; resticPassword?: string };
  filesSchedule: string;
  excludes: string;
  keepDaily: string;
  keepWeekly: string;
  keepMonthly: string;
  databaseMode: BackupDatabaseMode;
  baseBackupSchedule: string;
  retainBaseBackups: string;
  dumpSchedule: string;
  pgData: string;
  maxAgeHours: string;
  lowPriority: boolean;
  memoryMaxMB: string;
  minFreeMemoryMB: string;
  waitMaxMinutes: string;
}

const ref = (r: BackupVaultRef | undefined): VaultRef | null => (r ? { owner: r.owner, service: r.service } : null);

export function backupFormFrom(s: BackupSettings | undefined): BackupForm {
  return {
    enabled: s?.enabled ?? false,
    provider: s?.provider ?? "r2",
    accountId: s?.accountId ?? "",
    region: s?.region ?? "",
    endpoint: s?.endpoint ?? "",
    bucket: s?.bucket ?? "",
    prefix: s?.prefix ?? "",
    accessKeyRef: ref(s?.accessKeyRef),
    secretKeyRef: ref(s?.secretKeyRef),
    resticPasswordRef: ref(s?.resticPasswordRef),
    fields: {
      ...(s?.accessKeyRef?.field ? { accessKey: s.accessKeyRef.field } : {}),
      ...(s?.secretKeyRef?.field ? { secretKey: s.secretKeyRef.field } : {}),
      ...(s?.resticPasswordRef?.field ? { resticPassword: s.resticPasswordRef.field } : {}),
    },
    filesSchedule: s?.files.schedule ?? "0 3 * * *",
    excludes: (s?.files.excludes ?? DEFAULT_BACKUP_EXCLUDES).join("\n"),
    keepDaily: String(s?.files.keep.daily ?? 14),
    keepWeekly: String(s?.files.keep.weekly ?? 8),
    keepMonthly: String(s?.files.keep.monthly ?? 6),
    databaseMode: s?.database.mode ?? "off",
    baseBackupSchedule: s?.database.baseBackupSchedule ?? "30 2 * * *",
    retainBaseBackups: String(s?.database.retainBaseBackups ?? 14),
    dumpSchedule: s?.database.dumpSchedule ?? "30 2 * * *",
    pgData: s?.database.pgData ?? "",
    maxAgeHours: String(s?.alerts.maxAgeHours ?? 26),
    lowPriority: s?.resources?.lowPriority ?? true,
    memoryMaxMB: String(s?.resources?.memoryMaxMB ?? 768),
    minFreeMemoryMB: String(s?.resources?.minFreeMemoryMB ?? 1200),
    waitMaxMinutes: String(s?.resources?.waitMaxMinutes ?? 120),
  };
}

const int = (v: string, fallback: number) => {
  const n = Number(v.trim());
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};
const opt = (v: string) => (v.trim() ? v.trim() : null);
const withField = (r: VaultRef | null, field: string | undefined): BackupVaultRef | null => (r ? { ...r, ...(field ? { field } : {}) } : null);

/** The PUT /backup/config body for the form (fields that do not apply to the provider are cleared). */
export function backupPatchFrom(f: BackupForm): BackupConfigPatch {
  return {
    enabled: f.enabled,
    provider: f.provider,
    accountId: f.provider === "r2" ? opt(f.accountId) : null,
    region: f.provider === "r2" ? null : opt(f.region),
    endpoint: opt(f.endpoint),
    bucket: f.bucket.trim(),
    prefix: opt(f.prefix.replace(/^\/+|\/+$/g, "")),
    accessKeyRef: withField(f.accessKeyRef, f.fields.accessKey),
    secretKeyRef: withField(f.secretKeyRef, f.fields.secretKey),
    resticPasswordRef: withField(f.resticPasswordRef, f.fields.resticPassword),
    files: {
      schedule: f.filesSchedule.trim(),
      excludes: f.excludes.split("\n").map((x) => x.trim()).filter(Boolean),
      keep: { daily: int(f.keepDaily, 14), weekly: int(f.keepWeekly, 8), monthly: int(f.keepMonthly, 6) },
    },
    database: {
      mode: f.databaseMode,
      baseBackupSchedule: f.baseBackupSchedule.trim(),
      retainBaseBackups: Math.max(1, int(f.retainBaseBackups, 14)),
      dumpSchedule: f.dumpSchedule.trim(),
      pgData: opt(f.pgData),
    },
    alerts: { maxAgeHours: Math.max(1, int(f.maxAgeHours, 26)) },
    resources: {
      lowPriority: f.lowPriority,
      memoryMaxMB: int(f.memoryMaxMB, 768),
      minFreeMemoryMB: int(f.minFreeMemoryMB, 1200),
      waitMaxMinutes: int(f.waitMaxMinutes, 120),
    },
  };
}

/** "3 h ago", "2 d ago". */
export function backupAgeText(hours: number | undefined): string {
  if (hours === undefined) return "";
  return hours < 48 ? `${Math.round(hours)} h ago` : `${Math.round(hours / 24)} d ago`;
}
