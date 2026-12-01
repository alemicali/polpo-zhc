/**
 * «SSH»: Tailscale SSH on the computer, from the person's own tailnet devices.
 *
 * Off by default. The switch and who may connect (emails, group:, tag:, autogroup:) are saved; it
 * is applied now when the machine runs, else on its next start. Shows the state, the node, the ssh
 * command (copy), its tailnet IP and user, and the rule to add to the tailnet policy's "ssh"
 * section (Polpo cannot write the policy).
 */
import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { allowEntries } from "@/lib/computers-api";
import { computerOperatorApi, type ComputerSshStatus } from "@/lib/computer-operator-api";
import { cn } from "@/lib/utils";
import { ErrorLine, Notice } from "./computer-operator-shared";
import { errorMessage, relativeIt } from "@/lib/computer-operator-utils";

const STATE_LABELS: Record<ComputerSshStatus["state"], string> = {
  on: "Attivo", off: "Spento", "machine-off": "Computer spento", unavailable: "Non disponibile", error: "Errore",
};
const STATE_TONE: Record<ComputerSshStatus["state"], string> = {
  on: "text-success", off: "text-muted-foreground", "machine-off": "text-warning", unavailable: "text-warning", error: "text-destructive",
};

function CopyBox({ value, testId }: { value: string; testId?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1500); }
    catch { /* clipboard not available */ }
  };
  return (
    <div className="flex min-w-0 items-center gap-1.5 rounded-control border bg-muted/40 p-2" data-testid={testId}>
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs">{value}</code>
      <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" onClick={() => void copy()} aria-label="Copia">
        {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
      </Button>
    </div>
  );
}

export function ComputerSshTab({ computerId }: { computerId: string }) {
  const [status, setStatus] = useState<ComputerSshStatus>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [allowed, setAllowed] = useState("");
  const [dirty, setDirty] = useState(false);

  const apply = (s: ComputerSshStatus) => {
    setStatus(s);
    setEnabled(s.enabled);
    setAllowed(s.allowed.join("\n"));
    setDirty(false);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try { apply(await computerOperatorApi.ssh(computerId)); setError(null); }
    catch (e) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, [computerId]);
  useEffect(() => { void load(); }, [load]);

  const save = async () => {
    setSaving(true);
    setError(null);
    try { apply(await computerOperatorApi.setSsh(computerId, { enabled, allowed: allowEntries(allowed) })); }
    catch (e) { setError(errorMessage(e)); }
    finally { setSaving(false); }
  };

  if (loading && !status) {
    return <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="computer-ssh-tab"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Caricamento…</p>;
  }

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="computer-ssh-tab">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <Switch checked={enabled} onCheckedChange={(v) => { setEnabled(v); setDirty(true); }} data-testid="computer-ssh-enabled" />
          SSH tramite tailnet
        </label>
        {status && <span className={cn("text-xs", STATE_TONE[status.state])} data-testid="computer-ssh-state">{STATE_LABELS[status.state]}</span>}
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => void load()} disabled={loading} aria-label="Aggiorna">
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </Button>
      </div>

      <div className="space-y-1">
        <label htmlFor="computer-ssh-allowed" className="text-xs text-muted-foreground">Chi può collegarsi (email, group:, tag:, autogroup:; uno per riga o separati da virgola)</label>
        <Textarea id="computer-ssh-allowed" value={allowed} onChange={(e) => { setAllowed(e.target.value); setDirty(true); }} rows={3}
          placeholder={"tu@esempio.it\ngroup:ops"} className="font-mono text-xs" data-testid="computer-ssh-allowed" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void save()} disabled={saving || !dirty} data-testid="computer-ssh-save">
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Salva
        </Button>
        {status?.checkedAt && <span className="text-caption text-muted-foreground">Controllato {relativeIt(status.checkedAt)}</span>}
      </div>

      <ErrorLine error={error} testId="computer-ssh-error" />
      {status?.error && <ErrorLine error={status.error} testId="computer-ssh-status-error" />}
      {status?.state === "machine-off" && <Notice tone="info">Verrà applicato quando il computer si avvia.</Notice>}
      {status?.note && <p className="text-xs text-muted-foreground" data-testid="computer-ssh-note">{status.note}</p>}

      {status && (status.node || status.tailnetIp || status.user || status.dnsName) && (
        <dl className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-3 gap-y-1.5 text-xs" data-testid="computer-ssh-details">
          {status.node && <><dt className="text-muted-foreground">Nodo</dt><dd className="min-w-0 break-all font-mono">{status.node}</dd></>}
          {status.dnsName && <><dt className="text-muted-foreground">Nome DNS</dt><dd className="min-w-0 break-all font-mono">{status.dnsName}</dd></>}
          {status.tailnetIp && <><dt className="text-muted-foreground">IP tailnet</dt><dd className="min-w-0 break-all font-mono">{status.tailnetIp}</dd></>}
          {status.user && <><dt className="text-muted-foreground">Utente</dt><dd className="min-w-0 break-all font-mono">{status.user}</dd></>}
        </dl>
      )}

      {status?.command && (
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">Da un dispositivo del tuo tailnet:</p>
          <CopyBox value={status.command} testId="computer-ssh-command" />
        </div>
      )}

      {status?.policyRule && (
        <div className="space-y-1" data-testid="computer-ssh-policy">
          <p className="text-xs text-muted-foreground">Aggiungi questa regola alla sezione "ssh" della policy del tuo tailnet: Polpo non può scriverla.</p>
          <pre className="max-h-60 overflow-auto rounded-control border bg-muted/40 p-2 font-mono text-xs">{JSON.stringify(status.policyRule, null, 2)}</pre>
        </div>
      )}
    </div>
  );
}
