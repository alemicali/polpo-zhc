/**
 * Settings → Outputs: where task outputs live (settings.outputs). Default: this server's disk.
 * Bucket mode: once a task is finished (and the tasks depending on it too), its output files move
 * to a bucket of the Storage page (streamed, verified, then deleted locally); they keep their path,
 * so outcomes, the Files browser, downloads and MCP read them as before. Existing outputs move only
 * with the migration below (dry run first, progress, resumable).
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, CheckCircle2, Loader2, Play, RotateCw, Save, Search, Square } from "lucide-react";
import { toast } from "sonner";
import { usePolpo, useOutputsStorage } from "@polpo-ai/react";
import type { OutputsSettings } from "@polpo-ai/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { useStorage } from "@/hooks/use-storage";
import { formatOutputBytes, outputsFormFrom, outputsPatchFrom, type OutputsForm } from "@/lib/outputs-storage";

const selectClass = "h-8 rounded-md border bg-transparent px-2 text-xs";

export function OutputsSection() {
  const { client } = usePolpo();
  const { entries: storage, loading: storageLoading } = useStorage();
  const { status, scanResult, error, refetch, scan, migrate, cancel, retry } = useOutputsStorage();
  const [form, setForm] = useState<OutputsForm | null>(null);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<"scan" | "migrate" | "cancel" | "retry" | null>(null);

  const load = async () => {
    const config = await client.getConfig();
    setForm(outputsFormFrom(config.settings.outputs as OutputsSettings | undefined));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- load once
  useEffect(() => { void load().catch((e: Error) => toast.error(e.message)); }, [client]);

  if (error) return <p className="text-sm text-destructive" role="alert">{error.message}</p>;
  if (!form || !status) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>;
  const set = (patch: Partial<OutputsForm>) => setForm({ ...form, ...patch });
  const buckets = storage.filter((e) => e.provider !== "local");
  const migration = status.migration;
  const running = migration?.state === "running";
  const failed = status.queue.filter((q) => q.attempts > 0);
  const act = async (what: NonNullable<typeof busy>, fn: () => Promise<unknown>) => {
    setBusy(what);
    try { await fn(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(null); }
  };

  return (
    <div className="space-y-6" data-testid="outputs-settings">
      <section className="space-y-3">
        <div>
          <h2 className="text-h3 font-heading">Where task outputs live</h2>
          <p className="text-caption text-muted-foreground">
            The files agents register as results are kept in the task&apos;s output folder on this server. With a bucket, a finished task&apos;s outputs
            move to it (each file is uploaded, checked, then deleted here); they keep their path, so outcomes, Files, downloads and MCP read them as before.
            Off by default. Buckets come from the <Link className="underline" to="/storage">Storage</Link> page.
          </p>
        </div>
        <p className="text-caption text-muted-foreground">
          It can be turned on for a few tasks only: choose the bucket here, leave the switch off, and pick &quot;Bucket&quot; on an agent, a mission or a task
          (the most specific level wins: instance → agent → mission → task). Turning a level off never brings back files already moved: they stay in the bucket
          and are read, and restored for runs, through the same paths.
        </p>
        <label className="flex items-center gap-2 text-sm">
          <Switch checked={form.enabled} onCheckedChange={(v) => set({ enabled: v })} aria-label="Move every task's outputs to the bucket" data-testid="outputs-toggle" />
          Move every task&apos;s outputs to the bucket (the instance default)
        </label>
        {(
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1"><span className="text-xs font-medium">Bucket</span>
              <select className={`${selectClass} w-full`} value={form.bucket} onChange={(e) => set({ bucket: e.target.value })} aria-label="Bucket" data-testid="outputs-bucket">
                <option value="">{storageLoading ? "Loading…" : buckets.length ? "Choose a bucket" : "No bucket on the Storage page"}</option>
                {buckets.map((b) => <option key={b.id} value={b.id} disabled={b.keys.credentials !== "set"}>
                  {b.name} ({b.bucket}{b.prefix ? `/${b.prefix}` : ""}){b.keys.credentials !== "set" ? " · keys not set" : ""}
                </option>)}
              </select></label>
            <label className="space-y-1"><span className="text-xs font-medium">Optional delay before moving (minutes)</span>
              <Input className="h-8" value={form.keepLocalMinutes} onChange={(e) => set({ keepLocalMinutes: e.target.value })} placeholder="0" aria-label="Delay before moving" inputMode="numeric" /></label>
            <label className="space-y-1"><span className="text-xs font-medium">Key prefix</span>
              <Input className="h-8 font-mono" value={form.prefix} onChange={(e) => set({ prefix: e.target.value })} placeholder="polpo-outputs" aria-label="Key prefix" /></label>
            <label className="space-y-1"><span className="text-xs font-medium">Instance name in keys</span>
              <Input className="h-8 font-mono" value={form.instance} onChange={(e) => set({ instance: e.target.value })} placeholder="the project name" aria-label="Instance name" /></label>
          </div>
        )}
        <p className="flex items-start gap-1.5 text-caption" data-testid="outputs-status">
          {status.storage === "bucket" && status.bucket && !status.bucket.error
            ? <><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" /><span>New outputs move to {status.bucket.name}.</span></>
            : status.bucket?.error
              ? <><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" /><span className="text-warning">{status.bucket.error}</span></>
              : <span className="text-muted-foreground">{status.bucket ? `Outputs stay on this server, except for the agents, missions and tasks set to “Bucket” (${status.bucket.name}).` : "Outputs stay on this server's disk."}</span>}
        </p>
        <Button size="sm" disabled={saving || (form.enabled && !form.bucket)} onClick={() => {
          setSaving(true);
          void client.updateSettings({ outputs: outputsPatchFrom(form) })
            .then(async () => { toast.success("Outputs settings saved"); await Promise.all([load(), refetch()]); }, (e: Error) => toast.error(e.message))
            .finally(() => setSaving(false));
        }}>{saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Save</Button>
      </section>

      {status.storage === "bucket" && (
        <section className="space-y-3 border-t pt-4">
          <h2 className="text-h3 font-heading">Moves</h2>
          <p className="text-caption text-muted-foreground">
            {status.queue.length ? `${status.queue.length} finished task(s) waiting to move.` : "Nothing waiting to move."}
            {" "}A move that fails (bucket unreachable, keys wrong) keeps the files here and is retried later.
          </p>
          {failed.length > 0 && (
            <div className="space-y-2" data-testid="outputs-failed">
              <p className="flex items-start gap-1.5 text-caption text-warning">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{failed.length} task(s) could not move: {failed[0]!.lastError}</span>
              </p>
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void act("retry", retry)}>
                {busy === "retry" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCw className="h-3.5 w-3.5" />} Retry now
              </Button>
            </div>
          )}
        </section>
      )}

      <section className="space-y-3 border-t pt-4">
        <div>
          <h2 className="text-h3 font-heading">Move existing outputs</h2>
          <p className="text-caption text-muted-foreground">
            Outputs already on this server stay where they are until you move them. Count them first; the move runs in the background,
            deletes each file only after its copy is verified, skips running tasks, and can be stopped and run again to resume.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy !== null || running} onClick={() => void act("scan", scan)} data-testid="outputs-scan">
            {busy === "scan" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />} Count (dry run)
          </Button>
          <Button size="sm" disabled={busy !== null || running || status.storage !== "bucket" || !scanResult || scanResult.local.files === 0}
            onClick={() => void act("migrate", migrate)} data-testid="outputs-migrate">
            {busy === "migrate" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} Move to the bucket
          </Button>
          {running && (
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void act("cancel", cancel)}>
              {busy === "cancel" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />} Stop
            </Button>
          )}
        </div>
        {scanResult && (
          <p className="text-caption" data-testid="outputs-scan-result">
            On disk, movable: <strong>{scanResult.local.files}</strong> files in {scanResult.local.dirs} folders ({formatOutputBytes(scanResult.local.bytes)}).
            {" "}Running tasks (not moved): {scanResult.inUse.files} files ({formatOutputBytes(scanResult.inUse.bytes)}).
            {" "}Already in a bucket: {scanResult.inBucket.files} files ({formatOutputBytes(scanResult.inBucket.bytes)}).
            {status.storage !== "bucket" && <span className="text-muted-foreground"> Turn the bucket on and save to move them.</span>}
          </p>
        )}
        {migration && (
          <div className="space-y-1.5" data-testid="outputs-migration">
            <Progress value={migration.totalBytes ? Math.min(100, (migration.movedBytes / migration.totalBytes) * 100) : migration.state === "done" ? 100 : 0} />
            <p className="text-caption text-muted-foreground">
              {migration.state === "running" ? "Moving" : `Migration ${migration.state}`} · {migration.movedFiles}/{migration.totalFiles} files ·
              {" "}{formatOutputBytes(migration.movedBytes)} of {formatOutputBytes(migration.totalBytes)} to {migration.bucket.name}
              {migration.failedFiles ? ` · ${migration.failedFiles} failed (kept here)` : ""}
              {migration.current ? ` · now ${migration.current}` : ""}
            </p>
            {migration.error && <p className="text-caption text-destructive">{migration.error}</p>}
            {migration.errors.length > 0 && (
              <ul className="list-disc pl-5 text-caption text-warning">
                {migration.errors.slice(-3).map((e) => <li key={e.path} className="break-all">{e.path}: {e.error}</li>)}
              </ul>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
