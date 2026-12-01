/**
 * «Terminale»: a shell on the computer for the person (the operator terminal, its own WebSocket).
 *
 * It connects only when the person clicks «Apri terminale» (that starts the machine if it is off).
 * While an agent works on the computer the server refuses without force=1 (close code 4409): the
 * tab warns and asks for an explicit «Apri comunque». «Nuova shell» bumps the revision (a fresh
 * shell), «Chiudi sessione» kills it. Sessions are recorded in the computer's activity (who and
 * when, never what is typed).
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2, Plus, SquareTerminal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TerminalSession } from "@/pages/coding/terminal-session";
import type { ConnectionState } from "@/pages/coding/types";
import { computerOperatorApi, computerTerminalWsPath, type ComputerTerminalSession } from "@/lib/computer-operator-api";
import { cn } from "@/lib/utils";
import { ErrorLine, Notice } from "./computer-operator-shared";
import { errorMessage, relativeIt } from "@/lib/computer-operator-utils";

const SESSION = "main";
/** The server's close code when an agent works on the computer and force is missing. */
const AGENT_BUSY_CLOSE = 4409;

const STATE_LABELS: Record<ConnectionState, string> = {
  loading: "Preparazione…", connecting: "Connessione… (avvia il computer se è spento)", connected: "Connesso", closed: "Disconnesso", error: "Errore di connessione",
};
const STATE_TONE: Record<ConnectionState, string> = {
  loading: "text-muted-foreground", connecting: "text-warning", connected: "text-success", closed: "text-muted-foreground", error: "text-destructive",
};

export function ComputerTerminalTab({ computerId, agentBusy, active }: { computerId: string; agentBusy: boolean; active: boolean }) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [conn, setConn] = useState<ConnectionState>("closed");
  const [force, setForce] = useState(false);
  /** The server said an agent works on it (4409), even if the page did not know yet. */
  const [busyFromServer, setBusyFromServer] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<ComputerTerminalSession[]>([]);
  const [closing, setClosing] = useState(false);
  const busy = agentBusy || busyFromServer;

  const loadSessions = useCallback(async () => {
    try { setSessions((await computerOperatorApi.terminals(computerId)).sessions); }
    catch { /* the list is a hint */ }
  }, [computerId]);
  useEffect(() => { void loadSessions(); }, [loadSessions]);
  useEffect(() => { if (conn === "connected") void loadSessions(); }, [conn, loadSessions]);

  const onClose = useCallback((code: number, reason: string) => {
    if (code === AGENT_BUSY_CLOSE) {
      setBusyFromServer(true);
      setForce(false);
      setOpen(false);
      setError(reason || "Un agente sta lavorando su questo computer: conferma per aprire comunque.");
    } else if (code >= 4000) {
      setError(reason || `Il terminale è stato chiuso (codice ${code}).`);
    }
  }, []);

  const start = (withForce: boolean) => {
    setError(null);
    setForce(withForce);
    setOpen(true);
  };

  const closeSession = async () => {
    setClosing(true);
    setError(null);
    try {
      await computerOperatorApi.closeTerminal(computerId, SESSION);
      setOpen(false);
      setConn("closed");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setClosing(false);
      void loadSessions();
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="computer-terminal-tab">
      {busy && (
        <Notice testId="computer-terminal-agent-warning">
          Un agente sta lavorando su questo computer: quello che digiti può interferire.
        </Notice>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {!open ? (
          busy ? (
            <Button size="sm" variant="outline" className="border-warning/40 text-warning" onClick={() => start(true)} data-testid="computer-terminal-open-anyway">
              <SquareTerminal className="h-3.5 w-3.5" /> Apri comunque
            </Button>
          ) : (
            <Button size="sm" onClick={() => start(false)} data-testid="computer-terminal-open">
              <SquareTerminal className="h-3.5 w-3.5" /> Apri terminale
            </Button>
          )
        ) : (
          <>
            <Button size="sm" variant="outline" onClick={() => { setError(null); setRevision((r) => r + 1); }} data-testid="computer-terminal-new-shell">
              <Plus className="h-3.5 w-3.5" /> Nuova shell
            </Button>
            <Button size="sm" variant="ghost" className="text-destructive" disabled={closing} onClick={() => void closeSession()} data-testid="computer-terminal-close">
              {closing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />} Chiudi sessione
            </Button>
          </>
        )}
        {open && <span className={cn("text-caption", STATE_TONE[conn])} data-testid="computer-terminal-state">{STATE_LABELS[conn]}</span>}
        {!open && <span className="text-caption text-muted-foreground">Aprirlo avvia il computer se è spento.</span>}
      </div>

      <ErrorLine error={error} testId="computer-terminal-error" />

      {open && (
        <div className="relative h-96 min-w-0 overflow-hidden rounded-control border bg-card" data-testid="computer-terminal-box">
          <TerminalSession
            sessionId={SESSION}
            revision={revision}
            cwd=""
            active={active}
            wsPath={computerTerminalWsPath(computerId)}
            extraParams={force ? { force: "1" } : undefined}
            onConnectionChange={setConn}
            onClose={onClose}
          />
        </div>
      )}

      {sessions.length > 0 && (
        <ul className="space-y-1 text-xs text-muted-foreground" data-testid="computer-terminal-sessions">
          {sessions.map((s) => (
            <li key={s.sessionId} className="flex min-w-0 flex-wrap gap-x-2">
              <span className="font-mono text-foreground">{s.sessionId}</span>
              <span className="truncate">aperta da {s.openedBy}</span>
              <span>{relativeIt(s.startedAt)}</span>
              <span>{s.clients} {s.clients === 1 ? "connessione" : "connessioni"}</span>
            </li>
          ))}
        </ul>
      )}

      <p className="text-caption text-muted-foreground">Le sessioni vengono registrate nell'attività del computer (chi e quando, mai cosa digiti).</p>
    </div>
  );
}
