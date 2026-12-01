/**
 * A remote computer's disk on its page, without SSH: «Disco» (usage of / and /tmp, the biggest
 * directories, files deleted but still open, what each clean target frees, «Pulisci file temporanei»
 * with a confirmation) and, for admins, «Esegui comando» (one shell command on its machine: exit
 * code, stdout and stderr, capped at 64 KB). The scan runs on the machine: automatic only while it
 * runs; a stopped machine is started only when the person asks.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2, Play, RefreshCw, Sparkles, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import {
  ComputerRequestError, computersApi, formatBytes,
  type ComputerDiskCleanResult, type ComputerDiskCleanTarget, type ComputerDiskReport, type ComputerExecResult,
} from "@/lib/computers-api";
import { cn } from "@/lib/utils";

export const CLEAN_TARGET_LABELS: Record<ComputerDiskCleanTarget, string> = {
  "polpo-temp": "Archivi temporanei di Polpo (/tmp/.polpo-*)",
  "browser-cache": "Cache del browser (mai profili, cookie e accessi)",
  "apt-cache": "Cache dei pacchetti (apt)",
  "tmp-older-than-1d": "File in /tmp più vecchi di un giorno",
};

/** Sizes; a full disk shows 0 (formatBytes rounds up to 1 MB). */
const fmt = (n: number) => (n > 0 ? formatBytes(n) : "0 MB");
const usageTone = (pct: number) => (pct >= 95 ? "text-destructive" : pct >= 85 ? "text-warning" : "text-muted-foreground");
const barTone = (pct: number) => (pct >= 95 ? "[&>[data-slot=progress-indicator]]:bg-destructive" : pct >= 85 ? "[&>[data-slot=progress-indicator]]:bg-warning" : "");

export function ComputerDiskPanel({ computerId, running }: { computerId: string; running: boolean }) {
  const [report, setReport] = useState<ComputerDiskReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notRunning, setNotRunning] = useState(false);
  const [confirmClean, setConfirmClean] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleaned, setCleaned] = useState<ComputerDiskCleanResult | null>(null);

  const scan = useCallback(async (start = false) => {
    setLoading(true);
    try {
      setReport(await computersApi.disk(computerId, start));
      setError(null);
      setNotRunning(false);
    } catch (e) {
      if (e instanceof ComputerRequestError && e.code === "NOT_RUNNING") { setNotRunning(true); setError(null); }
      else setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [computerId]);

  // automatic only while it runs: the scan never wakes a machine by itself
  useEffect(() => {
    if (running) void scan();
    else setNotRunning(true);
  }, [running, scan]);

  const clean = async () => {
    setCleaning(true);
    try {
      const r = await computersApi.cleanDisk(computerId);
      setCleaned(r);
      setConfirmClean(false);
      await scan();
    } catch (e) {
      setError((e as Error).message);
      setConfirmClean(false);
    } finally {
      setCleaning(false);
    }
  };

  const reclaim = report ? (Object.entries(report.reclaimable) as Array<[ComputerDiskCleanTarget, { files: number; bytes: number }]>) : [];
  const reclaimBytes = reclaim.reduce((s, [, r]) => s + r.bytes, 0);
  // / and /tmp on the same filesystem: one bar
  const filesystems = report ? report.filesystems.filter((f, i, all) => all.findIndex((x) => x.filesystem === f.filesystem && x.mount === f.mount) === i) : [];

  return (
    <div className="flex flex-col gap-3" data-testid="computer-disk">
      {notRunning && !report && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>La macchina non è accesa: l'analisi del disco la avvia.</span>
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void scan(true)} data-testid="computer-disk-start">
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} Avvia e analizza
          </Button>
        </div>
      )}
      {loading && !report && !notRunning && <p className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Analizzo il disco…</p>}
      {error && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive" role="alert">{error}</p>}
      {cleaned && (
        <p className="rounded-lg border border-success/30 bg-success/5 p-2 text-xs text-success" role="status" data-testid="computer-disk-cleaned">
          Liberati {fmt(cleaned.freedBytes)}{cleaned.after ? ` · ora ${fmt(cleaned.after.availBytes)} liberi` : ""}
        </p>
      )}

      {report && (
        <>
          <div className="flex flex-col gap-2">
            {filesystems.map((f) => (
              <div key={f.path} className="flex flex-col gap-1" data-testid="computer-disk-usage">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono">{f.path}</span>
                  <span className={cn("tabular-nums", usageTone(f.usedPercent))}>{f.usedPercent}% · {fmt(f.availBytes)} liberi su {fmt(f.sizeBytes)}</span>
                </div>
                <Progress value={Math.min(100, f.usedPercent)} className={barTone(f.usedPercent)} aria-label={`Disco ${f.path} usato al ${f.usedPercent}%`} />
              </div>
            ))}
          </div>

          {report.top.length > 0 && (
            <div>
              <p className="mb-1 text-xs text-muted-foreground">Cartelle più grandi</p>
              <ul className="space-y-0.5 text-xs" data-testid="computer-disk-top">
                {report.top.slice(0, 10).map((t) => (
                  <li key={t.path} className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate font-mono" title={t.path}>{t.path}</span>
                    <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{fmt(t.bytes)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {report.deletedOpen.length > 0 && (
            <div>
              <p className="mb-1 text-xs text-muted-foreground">File cancellati ma ancora aperti (lo spazio torna quando il processo li chiude o si riavvia)</p>
              <ul className="space-y-0.5 text-xs">
                {report.deletedOpen.slice(0, 5).map((x) => (
                  <li key={`${x.pid}-${x.path}`} className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate font-mono" title={x.path}>{x.path}</span>
                    <span className="ml-auto shrink-0 text-muted-foreground">{fmt(x.bytes)} · {x.command} ({x.pid})</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div>
            <p className="mb-1 text-xs text-muted-foreground">Si può liberare</p>
            <ul className="space-y-0.5 text-xs" data-testid="computer-disk-reclaim">
              {reclaim.map(([t, r]) => (
                <li key={t} className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 truncate">{CLEAN_TARGET_LABELS[t]}</span>
                  <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">{r.bytes ? fmt(r.bytes) : "—"}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={cleaning || reclaimBytes === 0} onClick={() => setConfirmClean(true)} data-testid="computer-disk-clean">
              {cleaning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />} Pulisci file temporanei{reclaimBytes ? ` (${fmt(reclaimBytes)})` : ""}
            </Button>
            <Button size="sm" variant="outline" disabled={loading} onClick={() => void scan()} aria-label="Analizza di nuovo il disco">
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} /> Analizza
            </Button>
            <span className="text-caption text-muted-foreground">{new Date(report.at).toLocaleTimeString()}</span>
          </div>
        </>
      )}

      <Dialog open={confirmClean} onOpenChange={(open) => { if (!open && !cleaning) setConfirmClean(false); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Pulire i file temporanei?</DialogTitle>
            <DialogDescription>
              Vengono rimossi solo file che si possono perdere; i file in uso da un processo restano. Profili del browser, cookie e accessi non vengono toccati.
            </DialogDescription>
          </DialogHeader>
          <ul className="space-y-1 text-xs">
            {reclaim.filter(([, r]) => r.bytes > 0).map(([t, r]) => (
              <li key={t} className="flex gap-2"><span>{CLEAN_TARGET_LABELS[t]}</span><span className="ml-auto tabular-nums text-muted-foreground">{fmt(r.bytes)}</span></li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="outline" disabled={cleaning} onClick={() => setConfirmClean(false)}>Annulla</Button>
            <Button disabled={cleaning} onClick={() => void clean()} data-testid="computer-disk-clean-confirm">
              {cleaning && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Pulisci
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** «Esegui comando» (admins): one shell command on the machine, confirmed, with its output. */
export function ComputerExecBox({ computerId }: { computerId: string }) {
  const [command, setCommand] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ComputerExecResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setRunning(true);
    try {
      setResult(await computersApi.exec(computerId, command.trim()));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
      setConfirming(false);
    }
  };

  return (
    <div className="flex flex-col gap-2" data-testid="computer-exec">
      <p className="text-xs text-muted-foreground">
        Un comando sulla macchina, come il suo utente (niente SSH). Nessun segreto del server viene passato. Chi lo esegue e l'exit code finiscono nell'attività, l'output no.
      </p>
      <Textarea value={command} onChange={(e) => setCommand(e.target.value)} placeholder="du -xh -d2 /home | sort -rh | head -20" rows={2}
        className="font-mono text-xs" aria-label="Comando da eseguire" maxLength={8000} />
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={running || !command.trim()} onClick={() => setConfirming(true)} data-testid="computer-exec-run">
          {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Terminal className="h-3.5 w-3.5" />} Esegui
        </Button>
        <span className="text-caption text-muted-foreground">al massimo 30 s · output fino a 64 KB</span>
      </div>
      {error && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive" role="alert">{error}</p>}
      {result && (
        <div className="flex flex-col gap-1" data-testid="computer-exec-result">
          <p className={cn("text-xs", result.exitCode === 0 ? "text-success" : "text-destructive")}>
            Exit {result.exitCode}{result.timedOut ? " (tempo scaduto)" : ""} · {(result.durationMs / 1000).toFixed(1)} s
          </p>
          {result.stdout && <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-control bg-muted p-2 font-mono text-xs">{result.stdout}{result.truncated.stdout ? "\n… (tagliato a 64 KB)" : ""}</pre>}
          {result.stderr && <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-control bg-destructive/5 p-2 font-mono text-xs text-destructive">{result.stderr}{result.truncated.stderr ? "\n… (tagliato a 64 KB)" : ""}</pre>}
        </div>
      )}
      <Dialog open={confirming} onOpenChange={(open) => { if (!open && !running) setConfirming(false); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Eseguire il comando?</DialogTitle>
            <DialogDescription>Gira sulla macchina del computer, senza annullamento.</DialogDescription>
          </DialogHeader>
          <pre className="whitespace-pre-wrap break-all rounded-control bg-muted p-2 font-mono text-xs">{command.trim()}</pre>
          <DialogFooter>
            <Button variant="outline" disabled={running} onClick={() => setConfirming(false)}>Annulla</Button>
            <Button disabled={running} onClick={() => void run()} data-testid="computer-exec-confirm">
              {running && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Esegui
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

