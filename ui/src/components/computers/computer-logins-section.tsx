/**
 * A remote computer's sign-ins kept across a recreation (persistLogins): what the server keeps
 * (never the contents), a copy now, and putting it back on the running machine (two clicks: it
 * overwrites those files). A machine recreated from its image gets them back by itself.
 */
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { computersApi, formatBytes, formatLastUsed, type Computer, type ComputerLogins } from "@/lib/computers-api";

export function ComputerLoginsSection({ computer, onChanged }: { computer: Computer; onChanged?: (logins: ComputerLogins) => void }) {
  const [logins, setLogins] = useState<ComputerLogins | undefined>(computer.logins);
  const [busy, setBusy] = useState<"backup" | "restore" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const l = logins ?? computer.logins;
  const running = computer.status === "running";

  const run = async (what: "backup" | "restore") => {
    setBusy(what);
    setMessage(null);
    try {
      const next = what === "backup" ? await computersApi.backupLogins(computer.id) : await computersApi.restoreLogins(computer.id);
      setLogins(next);
      onChanged?.(next);
      setMessage({ tone: "ok", text: next.note ?? (what === "backup" ? "Accessi copiati." : "Accessi rimessi sul computer.") });
    } catch (e) {
      setMessage({ tone: "bad", text: (e as Error).message });
    } finally {
      setBusy(null);
      setConfirming(false);
    }
  };

  if (!l) return null;
  if (!l.enabled) {
    return <p className="text-xs text-muted-foreground" data-testid="computer-logins-off">Non conservati: una macchina ricreata dall'immagine riparte senza accessi. Attivali da Edit.</p>;
  }
  return (
    <div className="flex flex-col gap-2 text-xs" data-testid="computer-logins">
      <dl className="grid grid-cols-[minmax(6.5rem,auto)_1fr] gap-x-3 gap-y-1.5">
        <dt className="text-muted-foreground">Copia</dt>
        <dd className="min-w-0 break-words" data-testid="computer-logins-copy">
          {l.at ? `${formatLastUsed(l.at)}${l.bytes !== undefined ? ` · ${formatBytes(l.bytes)}` : ""}${l.entries !== undefined ? ` · ${l.entries} file` : ""}${l.tier === "essential" ? " · senza IndexedDB (sopra il limite)" : ""}` : "nessuna ancora (si fa mentre è acceso)"}
        </dd>
        {!!l.profiles?.length && (<><dt className="text-muted-foreground">Profili browser</dt><dd className="min-w-0 break-words">{l.profiles.join(", ")}</dd></>)}
        {!!l.sources?.length && (<><dt className="text-muted-foreground">Cartelle</dt><dd className="min-w-0 break-words font-mono">{l.sources.join(" · ")}</dd></>)}
        {!!l.restoredAt && (<><dt className="text-muted-foreground">Rimessi</dt><dd>{formatLastUsed(l.restoredAt)}</dd></>)}
        {!!l.lastError && (<><dt className="text-muted-foreground">Ultimo errore</dt><dd className="min-w-0 break-words text-warning">{l.lastError}</dd></>)}
      </dl>
      <p className="text-muted-foreground">Copia cifrata sul server degli accessi degli account CLI (Claude Code, Codex) e dei profili del browser: torna da sola su una macchina ricreata dall'immagine (Recupera, Reset).</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={!running || !!busy} onClick={() => void run("backup")} data-testid="computer-logins-backup"
          title={running ? undefined : "Accendi il computer per copiare i suoi accessi"}>
          {busy === "backup" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Copia ora
        </Button>
        {!!l.at && (confirming ? (
          <Button size="sm" variant="destructive" disabled={!running || !!busy} onClick={() => void run("restore")} data-testid="computer-logins-restore-confirm">
            {busy === "restore" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}Conferma: sovrascrive gli accessi attuali
          </Button>
        ) : (
          <Button size="sm" variant="ghost" disabled={!running || !!busy} onClick={() => setConfirming(true)} data-testid="computer-logins-restore">Rimetti sul computer</Button>
        ))}
      </div>
      {message && <p className={message.tone === "ok" ? "text-success" : "text-destructive"} data-testid="computer-logins-message">{message.text}</p>}
    </div>
  );
}
