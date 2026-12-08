/**
 * Settings → Backup: off-host backups of this instance to an S3 bucket (Cloudflare R2, OVHcloud
 * Object Storage, any S3) — restic for the files, WAL-G point-in-time recovery or pg_dump for
 * Postgres. The provider presets, three vault entries (access key, secret key, restic's repository
 * password: never the keys), the schedules and retention, enable, Test connection, Run now, the
 * newest backups and the latest runs. Restores run on the server's command line (docs/backup.md).
 */
import { useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, Play, Plug, Save, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { useBackup } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { VaultRefPicker } from "@/components/vault/vault-ref-picker";
import { BACKUP_PROVIDER_PRESETS, OVH_REGION_CHOICES, backupAgeText, backupFormFrom, backupPatchFrom, type BackupForm } from "@/lib/backup";

const selectClass = "h-8 rounded-md border bg-transparent px-2 text-xs";

function when(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function BackupSection() {
  const { status, isLoading, error, save, run, verify, test } = useBackup();
  const [form, setForm] = useState<BackupForm | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  if (error && !status) return <p className="text-sm text-destructive" role="alert">{error.message}</p>;
  if (isLoading || !status) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>;
  const f = form ?? backupFormFrom(status.config);
  const set = (patch: Partial<BackupForm>) => setForm({ ...f, ...patch });
  const preset = BACKUP_PROVIDER_PRESETS.find((p) => p.id === f.provider)!;
  const missing = Object.entries(status.binaries).filter(([k, b]) => !b.found && (k === "restic" || (k === "walg" && f.databaseMode === "pitr") || (k === "pgDump" && f.databaseMode === "dump")));

  const act = (name: string, fn: () => Promise<unknown>, done: (r: unknown) => void) => {
    setBusy(name);
    void fn().then(done, (e: Error) => toast.error(e.message)).finally(() => setBusy(null));
  };

  return (
    <div className="space-y-6" data-testid="backup-settings">
      <section className="space-y-3">
        <div>
          <h2 className="text-h3 font-heading">Backups</h2>
          <p className="text-caption text-muted-foreground">
            Off-host copies of this instance in a bucket: restic backs up the files (encrypted, deduplicated, with a retention policy);
            Postgres is backed up with WAL-G for point-in-time recovery, or with pg_dump. Keys stay in the vault: choose the entries that hold them.
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={f.enabled} onChange={(e) => set({ enabled: e.target.checked })} aria-label="Enable backups" data-testid="backup-enabled" />
          Run the scheduled backups
        </label>
        {missing.length > 0 && (
          <p className="flex items-start gap-1.5 text-caption text-warning" data-testid="backup-missing-binary">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>Not installed on this server: {missing.map(([k, b]) => `${k === "pgDump" ? "pg_dump" : k === "walg" ? "wal-g" : k} (or set ${b.envVar})`).join(", ")}.</span>
          </p>
        )}
        {status.alerts.map((a, i) => (
          <p key={i} className="flex items-start gap-1.5 text-caption text-warning" data-testid="backup-alert">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /><span>{a.message}</span>
          </p>
        ))}
      </section>

      <section className="space-y-3 border-t pt-4">
        <h2 className="text-h3 font-heading">Bucket</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1"><span className="text-xs font-medium">Provider</span>
            <select className={`${selectClass} w-full`} value={f.provider} onChange={(e) => {
              const provider = e.target.value as BackupForm["provider"];
              set({ provider, ...(provider === "ovh" && !OVH_REGION_CHOICES.includes(f.region) ? { region: "gra" } : {}) });
            }} aria-label="Provider">
              {BACKUP_PROVIDER_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
            <span className="block text-micro text-muted-foreground">{preset.hint}</span></label>
          {f.provider === "r2" && <label className="space-y-1"><span className="text-xs font-medium">Cloudflare account id</span>
            <Input className="h-8 font-mono" value={f.accountId} onChange={(e) => set({ accountId: e.target.value })} placeholder="32 hex characters" aria-label="Account id" /></label>}
          {f.provider === "ovh" && <label className="space-y-1"><span className="text-xs font-medium">Region</span>
            <select className={`${selectClass} w-full`} value={f.region || "gra"} onChange={(e) => set({ region: e.target.value })} aria-label="Region">
              {OVH_REGION_CHOICES.map((r) => <option key={r} value={r}>{r}</option>)}
            </select></label>}
          {f.provider === "s3" && <>
            <label className="space-y-1"><span className="text-xs font-medium">Endpoint</span>
              <Input className="h-8 font-mono" value={f.endpoint} onChange={(e) => set({ endpoint: e.target.value })} placeholder="https://s3.eu-central-1.amazonaws.com" aria-label="Endpoint" /></label>
            <label className="space-y-1"><span className="text-xs font-medium">Region</span>
              <Input className="h-8 font-mono" value={f.region} onChange={(e) => set({ region: e.target.value })} placeholder="eu-central-1" aria-label="Region" /></label>
          </>}
          <label className="space-y-1"><span className="text-xs font-medium">Bucket</span>
            <Input className="h-8 font-mono" value={f.bucket} onChange={(e) => set({ bucket: e.target.value })} placeholder="polpo-backups" aria-label="Bucket" /></label>
          <label className="space-y-1"><span className="text-xs font-medium">Prefix (optional)</span>
            <Input className="h-8 font-mono" value={f.prefix} onChange={(e) => set({ prefix: e.target.value })} placeholder="instance-name" aria-label="Prefix" /></label>
          <div className="space-y-1"><span className="text-xs font-medium">Access key id (vault entry)</span>
            <VaultRefPicker value={f.accessKeyRef} onChange={(v) => set({ accessKeyRef: v })} requiredKeys={["accessKeyId"]} aria-label="Access key vault entry" /></div>
          <div className="space-y-1"><span className="text-xs font-medium">Secret access key (vault entry)</span>
            <VaultRefPicker value={f.secretKeyRef} onChange={(v) => set({ secretKeyRef: v })} requiredKeys={["secretAccessKey"]} aria-label="Secret key vault entry" /></div>
          <div className="space-y-1"><span className="text-xs font-medium">restic repository password (vault entry)</span>
            <VaultRefPicker value={f.resticPasswordRef} onChange={(v) => set({ resticPasswordRef: v })} aria-label="Restic password vault entry" />
            <span className="block text-micro text-muted-foreground">Keep a copy elsewhere: without it the backups cannot be read.</span></div>
        </div>
        <div className="space-y-1 text-caption" data-testid="backup-keys">
          {Object.entries(status.credentials).map(([k, v]) => (
            <p key={k} className="flex items-start gap-1.5">
              {v.ok ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" /> : <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />}
              <span className={v.ok ? "text-muted-foreground" : "text-warning"}>{k === "accessKey" ? "Access key" : k === "secretKey" ? "Secret key" : "restic password"}: {v.detail}</span>
            </p>
          ))}
        </div>
      </section>

      <section className="space-y-3 border-t pt-4">
        <h2 className="text-h3 font-heading">Files</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1"><span className="text-xs font-medium">Schedule (cron)</span>
            <Input className="h-8 font-mono" value={f.filesSchedule} onChange={(e) => set({ filesSchedule: e.target.value })} placeholder="0 3 * * *" aria-label="Files schedule" /></label>
          <div className="grid grid-cols-3 gap-2">
            <label className="space-y-1"><span className="text-xs font-medium">Daily</span>
              <Input className="h-8" value={f.keepDaily} onChange={(e) => set({ keepDaily: e.target.value })} inputMode="numeric" aria-label="Keep daily" /></label>
            <label className="space-y-1"><span className="text-xs font-medium">Weekly</span>
              <Input className="h-8" value={f.keepWeekly} onChange={(e) => set({ keepWeekly: e.target.value })} inputMode="numeric" aria-label="Keep weekly" /></label>
            <label className="space-y-1"><span className="text-xs font-medium">Monthly</span>
              <Input className="h-8" value={f.keepMonthly} onChange={(e) => set({ keepMonthly: e.target.value })} inputMode="numeric" aria-label="Keep monthly" /></label>
          </div>
        </div>
        <label className="block space-y-1"><span className="text-xs font-medium">Excluded (one pattern per line)</span>
          <textarea className="min-h-20 w-full rounded-md border bg-transparent px-2 py-1 font-mono text-xs" value={f.excludes} onChange={(e) => set({ excludes: e.target.value })} aria-label="Excludes" /></label>
      </section>

      <section className="space-y-3 border-t pt-4">
        <h2 className="text-h3 font-heading">Database</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1"><span className="text-xs font-medium">Mode</span>
            <select className={`${selectClass} w-full`} value={f.databaseMode} onChange={(e) => set({ databaseMode: e.target.value as BackupForm["databaseMode"] })} aria-label="Database mode">
              <option value="pitr">Point-in-time recovery (WAL-G)</option>
              <option value="dump">Nightly dump (pg_dump)</option>
              <option value="off">Off</option>
            </select></label>
          {f.databaseMode === "pitr" && <>
            <label className="space-y-1"><span className="text-xs font-medium">Postgres data directory</span>
              <Input className="h-8 font-mono" value={f.pgData} onChange={(e) => set({ pgData: e.target.value })} placeholder="/var/lib/postgresql/16/main" aria-label="Postgres data directory" /></label>
            <label className="space-y-1"><span className="text-xs font-medium">Base backup schedule (cron)</span>
              <Input className="h-8 font-mono" value={f.baseBackupSchedule} onChange={(e) => set({ baseBackupSchedule: e.target.value })} aria-label="Base backup schedule" /></label>
            <label className="space-y-1"><span className="text-xs font-medium">Full base backups kept</span>
              <Input className="h-8" value={f.retainBaseBackups} onChange={(e) => set({ retainBaseBackups: e.target.value })} inputMode="numeric" aria-label="Base backups kept" /></label>
          </>}
          {f.databaseMode === "dump" && <label className="space-y-1"><span className="text-xs font-medium">Dump schedule (cron)</span>
            <Input className="h-8 font-mono" value={f.dumpSchedule} onChange={(e) => set({ dumpSchedule: e.target.value })} aria-label="Dump schedule" /></label>}
          <label className="space-y-1"><span className="text-xs font-medium">Alert when the newest backup is older than (hours)</span>
            <Input className="h-8" value={f.maxAgeHours} onChange={(e) => set({ maxAgeHours: e.target.value })} inputMode="numeric" aria-label="Alert after hours" /></label>
        </div>
        {f.databaseMode === "pitr" && status.postgresConf && (
          <div className="space-y-1" data-testid="backup-postgres-conf">
            <p className="text-caption text-muted-foreground">Add to postgresql.conf, then restart Postgres:</p>
            <pre className="overflow-x-auto rounded-md border bg-muted/40 p-2 font-mono text-xs">{status.postgresConf.join("\n")}</pre>
          </div>
        )}
      </section>

      <section className="space-y-3 border-t pt-4" data-testid="backup-resources">
        <h2 className="text-h3 font-heading">Sharing the server</h2>
        <div>
          <p className="text-caption text-muted-foreground">
            Backups run beside the agents: at the lowest priority they only use CPU and disk left free, a memory cap stops the backup (never the agents) if it grows,
            one backup runs at a time across the instances of this server, and a scheduled one waits while memory is low.
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={f.lowPriority} onChange={(e) => set({ lowPriority: e.target.checked })} aria-label="Low priority" data-testid="backup-low-priority" />
          Lowest CPU and disk priority
        </label>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="space-y-1"><span className="text-xs font-medium">Memory cap (MB, 0 = none)</span>
            <Input className="h-8" value={f.memoryMaxMB} onChange={(e) => set({ memoryMaxMB: e.target.value })} inputMode="numeric" aria-label="Memory cap" /></label>
          <label className="space-y-1"><span className="text-xs font-medium">Wait while free memory is under (MB, 0 = never)</span>
            <Input className="h-8" value={f.minFreeMemoryMB} onChange={(e) => set({ minFreeMemoryMB: e.target.value })} inputMode="numeric" aria-label="Minimum free memory" /></label>
          <label className="space-y-1"><span className="text-xs font-medium">Give up after waiting (minutes)</span>
            <Input className="h-8" value={f.waitMaxMinutes} onChange={(e) => set({ waitMaxMinutes: e.target.value })} inputMode="numeric" aria-label="Maximum wait" /></label>
        </div>
      </section>

      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!!busy} onClick={() => act("save", () => save(backupPatchFrom(f)), () => { toast.success("Backup settings saved"); setForm(null); })}>
          {busy === "save" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Save
        </Button>
        <Button size="sm" variant="outline" disabled={!!busy || !status.configured} onClick={() => act("test", test, (r) => {
          const t = r as { ok: boolean; detail: string };
          if (t.ok) toast.success(t.detail); else toast.error(t.detail);
        })}>{busy === "test" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plug className="h-3.5 w-3.5" />} Test connection</Button>
        <Button size="sm" variant="outline" disabled={!!busy || !status.configured} onClick={() => act("run", () => run("all"), () => toast.success("Backup started"))}>
          {busy === "run" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} Run now
        </Button>
        <Button size="sm" variant="outline" disabled={!!busy || !status.configured} onClick={() => act("verify", verify, (r) => {
          const v = r as { ok: boolean; error?: string; detail?: string };
          if (v.ok) toast.success("Backups verified"); else toast.error(v.error ?? "Verification failed");
        })}>{busy === "verify" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />} Verify</Button>
      </div>

      {status.configured && (
        <section className="space-y-3 border-t pt-4" data-testid="backup-history">
          <h2 className="text-h3 font-heading">Latest backups</h2>
          <div className="space-y-1 text-caption">
            {status.ages.map((a) => (
              <p key={a.kind} data-age={a.kind} className={a.stale ? "text-warning" : "text-muted-foreground"}>
                {a.kind === "files" ? "Files" : "Database"}: {a.lastOkAt ? `${when(a.lastOkAt)} (${backupAgeText(a.ageHours)})` : "no backup yet"}{a.stale ? " · too old" : ""}
              </p>
            ))}
            {status.running.map((r) => <p key={r.kind} className="text-muted-foreground"><Loader2 className="mr-1 inline h-3 w-3 animate-spin" />{r.kind} {r.waiting ? `waiting for ${r.waiting === "memory" ? "free memory" : "another backup on this server"}` : "running"} since {when(r.startedAt)}</p>)}
          </div>
          {status.lastRuns.length > 0 ? (
            <ul className="divide-y rounded-md border text-caption">
              {status.lastRuns.slice(0, 10).map((r) => (
                <li key={r.id} className="flex items-start gap-2 px-3 py-2" data-run={r.id}>
                  {r.ok ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" /> : <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />}
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{r.kind}{r.mode ? ` (${r.mode})` : ""}</span>
                    <span className="text-muted-foreground"> · {when(r.startedAt)} · {Math.round(r.durationMs / 1000)}s · {r.trigger}</span>
                    {r.snapshotId && <span className="font-mono text-muted-foreground"> · {r.snapshotId.slice(0, 8)}</span>}
                    {r.error && <span className="block break-words text-destructive">{r.error}</span>}
                  </span>
                </li>
              ))}
            </ul>
          ) : <p className="text-caption text-muted-foreground">No runs yet.</p>}
          <p className="text-caption text-muted-foreground">
            Restores run on the server: <code className="font-mono">polpo backup restore-files --snapshot latest --target &lt;empty dir&gt;</code>,{" "}
            <code className="font-mono">polpo backup restore-db --target-time &lt;ISO&gt; --pgdata &lt;new dir&gt;</code>.
          </p>
        </section>
      )}
    </div>
  );
}
