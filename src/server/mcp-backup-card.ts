/**
 * The backup card (MCP App, widgets/backup-card): whether the instance's backups are set up and
 * enabled, where they go, whether the tools and keys are ready, the newest successful backup of the
 * files and of the database with its age (stale past the alert), the alerts, the next runs and the
 * latest runs — built from GET /api/v1/backup/status. The text form is what hosts without apps (and
 * the model) read.
 */
import type { CardAppearance } from "./mcp-server/card-appearance.js";

export interface BackupCardRun { id: string; kind: string; mode?: string; trigger: string; startedAt: string; durationMs: number; ok: boolean; snapshotId?: string; backupName?: string; error?: string }
export interface BackupCardAge { kind: string; lastOkAt?: string; ageHours?: number; stale: boolean }
export interface BackupCard {
  kind: "backup";
  key: { createdAt: number; seq: number };
  generatedAt: string;
  configured: boolean;
  enabled: boolean;
  provider?: string;
  target?: string;
  databaseMode?: string;
  missing: string[];
  keyProblems: string[];
  ages: BackupCardAge[];
  alerts: string[];
  problems: string[];
  nextRuns: { files?: string; database?: string };
  running: string[];
  runs: BackupCardRun[];
  link?: string;
  appearance?: CardAppearance;
}

export interface BackupCardInput {
  configured: boolean; enabled: boolean;
  config?: { provider: string; bucket: string; prefix?: string; database: { mode: string } };
  binaries: Record<string, { found: boolean; envVar: string }>;
  credentials: Record<string, { ok: boolean; detail: string }>;
  ages: BackupCardAge[];
  alerts: Array<{ message: string }>;
  problems: string[];
  nextRuns: { files?: string; database?: string };
  running: Array<{ kind: string }>;
  lastRuns: BackupCardRun[];
}

export function buildBackupCard(s: BackupCardInput & { key: BackupCard["key"]; link?: string }): BackupCard {
  const c = s.config;
  return {
    kind: "backup", key: s.key, generatedAt: new Date().toISOString(),
    configured: s.configured, enabled: s.enabled,
    ...(c ? { provider: c.provider, target: `${c.bucket}${c.prefix ? `/${c.prefix}` : ""}`, databaseMode: c.database.mode } : {}),
    missing: Object.entries(s.binaries).filter(([, b]) => !b.found).map(([k, b]) => `${k} (${b.envVar})`),
    keyProblems: Object.entries(s.credentials).filter(([, v]) => !v.ok).map(([k, v]) => `${k}: ${v.detail}`),
    ages: s.ages, alerts: s.alerts.map((a) => a.message), problems: s.problems,
    nextRuns: s.nextRuns, running: s.running.map((r) => r.kind),
    runs: s.lastRuns.slice(0, 8).map((r) => ({
      id: r.id, kind: r.kind, ...(r.mode ? { mode: r.mode } : {}), trigger: r.trigger, startedAt: r.startedAt, durationMs: r.durationMs, ok: r.ok,
      ...(r.snapshotId ? { snapshotId: r.snapshotId } : {}), ...(r.backupName ? { backupName: r.backupName } : {}), ...(r.error ? { error: r.error } : {}),
    })),
    ...(s.link ? { link: s.link } : {}),
  };
}

export function backupCardText(c: BackupCard): string {
  if (!c.configured) return `Backups are not set up.${c.link ? ` Set them up: ${c.link}` : ""}`;
  const next = [c.nextRuns.files && `files ${c.nextRuns.files}`, c.nextRuns.database && `database ${c.nextRuns.database}`].filter(Boolean).join(", ");
  return [
    `Backups ${c.enabled ? "enabled" : "DISABLED"} · ${c.provider} ${c.target} · database ${c.databaseMode}`,
    ...c.ages.map((a) => `${a.kind}: ${a.lastOkAt ? `newest ${a.lastOkAt} (${a.ageHours} h${a.stale ? ", STALE" : ""})` : "no backup yet"}`),
    ...(c.missing.length ? [`missing: ${c.missing.join(", ")}`] : []),
    ...(c.keyProblems.length ? [`keys: ${c.keyProblems.join("; ")}`] : []),
    ...(c.alerts.length ? [`alerts: ${c.alerts.join("; ")}`] : []),
    ...(c.problems.length ? [`problems: ${c.problems.join("; ")}`] : []),
    ...(next ? [`next: ${next}`] : []),
    ...(c.running.length ? [`running: ${c.running.join(", ")}`] : []),
    ...c.runs.map((r) => `- ${r.startedAt} ${r.kind} ${r.ok ? "ok" : `FAILED${r.error ? `: ${r.error}` : ""}`}`),
    ...(c.link ? [c.link] : []),
  ].join("\n");
}
