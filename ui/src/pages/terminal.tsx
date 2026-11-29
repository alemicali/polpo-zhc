import { useEffect, useState } from "react";
import { Loader2, ShieldAlert, RefreshCcw, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiUrl } from "@/lib/config";
import { cn } from "@/lib/utils";
import { TerminalSession } from "@/pages/coding/terminal-session";
import { PageFill } from "@/components/layout/page-scroll";

type TerminalStatus = {
  enabled: boolean;
  workDir: string;
  agentWorkDir: string;
  shell: string;
};

type ConnectionState = "loading" | "connecting" | "connected" | "closed" | "error";
type TerminalTab = {
  id: string;
  name: string;
  revision: number;
};

function createTerminalTab(index: number): TerminalTab {
  const id = `term_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  return { id, name: `Terminal ${index}`, revision: 0 };
}

export function TerminalPage() {
  const [status, setStatus] = useState<TerminalStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [loadingStep] = useState("Checking terminal status...");
  const [tabs, setTabs] = useState<TerminalTab[]>(() => [createTerminalTab(1)]);
  const [activeId, setActiveId] = useState(() => tabs[0].id);
  const [connections, setConnections] = useState<Record<string, ConnectionState>>({});

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8_000);

    fetch(apiUrl("/api/v1/terminal/status"), { credentials: "include", signal: controller.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!res.ok || !body?.ok) {
          throw new Error(body?.error || `Terminal status failed (${res.status})`);
        }
        return body.data as TerminalStatus;
      })
      .then((data) => {
        if (!cancelled) setStatus(data);
      })
      .catch((err) => {
        if (!cancelled) {
          setStatusError(err instanceof Error && err.name === "AbortError"
            ? "Terminal status request timed out."
            : err instanceof Error ? err.message : "Terminal status failed");
        }
      });

    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, []);

  const retryStatus = () => {
    setStatus(null);
    setStatusError(null);
    window.location.reload();
  };

  const addTab = () => {
    const tab = createTerminalTab(tabs.length + 1);
    setTabs((current) => [...current, tab]);
    setActiveId(tab.id);
  };

  const closeTab = (id: string) => {
    setTabs((current) => {
      if (current.length <= 1) return current;
      const index = current.findIndex((tab) => tab.id === id);
      const next = current.filter((tab) => tab.id !== id);
      if (activeId === id) {
        setActiveId(next[Math.max(0, index - 1)]?.id ?? next[0].id);
      }
      setConnections((states) => {
        const { [id]: _closed, ...rest } = states;
        return rest;
      });
      return next;
    });
  };

  const restartActive = () => {
    setTabs((current) => current.map((tab) =>
      tab.id === activeId ? { ...tab, revision: tab.revision + 1 } : tab,
    ));
  };

  const updateConnection = (id: string, state: ConnectionState) => {
    setConnections((current) => ({ ...current, [id]: state }));
  };

  const activeTab = tabs.find((tab) => tab.id === activeId) ?? tabs[0];
  const activeConnection = connections[activeId] ?? "loading";

  if (statusError) {
    return (
      <TerminalShell>
        <TerminalNotice
          icon={<ShieldAlert className="h-5 w-5" />}
          title="Terminal unavailable"
          detail={statusError}
          action={<Button size="sm" variant="outline" onClick={retryStatus}><RefreshCcw className="h-4 w-4" /> Retry</Button>}
        />
      </TerminalShell>
    );
  }

  if (!status) {
    return (
      <TerminalShell>
        <TerminalNotice
          icon={<Loader2 className="h-5 w-5 animate-spin" />}
          title="Loading terminal"
          detail={loadingStep}
        />
      </TerminalShell>
    );
  }

  if (!status.enabled) {
    return (
      <TerminalShell>
        <TerminalNotice
          icon={<ShieldAlert className="h-5 w-5" />}
          title="Terminal disabled"
          detail="Set POLPO_TERMINAL_ENABLED=true on the server to enable interactive shell sessions."
        />
      </TerminalShell>
    );
  }

  return (
    <TerminalShell>
      <PageFill className="bg-card text-card-foreground">
        <div className="flex h-9 shrink-0 items-center border-b border-border bg-muted/40 px-1">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => {
            const selected = tab.id === activeId;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveId(tab.id)}
                className={cn(
                  "group inline-flex h-8 max-w-[180px] shrink-0 items-center gap-2 px-2 text-xs transition-colors",
                  selected ? "bg-background text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <StatusDot state={connections[tab.id] ?? "loading"} />
                <span className="truncate">{tab.name}</span>
                <span
                  role="button"
                  tabIndex={0}
                  onClick={(event) => {
                    event.stopPropagation();
                    closeTab(tab.id);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      event.stopPropagation();
                      closeTab(tab.id);
                    }
                  }}
                  className={cn(
                    "ml-1 inline-flex h-5 w-5 shrink-0 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground",
                    tabs.length <= 1 && "pointer-events-none opacity-30",
                  )}
                  aria-label={`Close ${tab.name}`}
                >
                  <X className="h-3.5 w-3.5" />
                </span>
              </button>
            );
          })}
          <Button size="icon" variant="ghost" className="h-8 w-8 shrink-0 rounded-none text-muted-foreground hover:bg-accent/60 hover:text-foreground" onClick={addTab}>
            <Plus className="h-4 w-4" />
          </Button>
          </div>
          <div className="flex shrink-0 items-center gap-2 pl-2 text-xs text-muted-foreground">
            <StatusDot state={activeConnection} />
            <span className="hidden truncate sm:inline">{activeConnection}</span>
            <button
              type="button"
              onClick={restartActive}
              title="Restart terminal"
              aria-label="Restart terminal"
              className="inline-flex h-8 w-8 items-center justify-center text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
            >
              <RefreshCcw className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="relative min-h-0 flex-1 overflow-hidden">
          {tabs.map((tab) => (
            <TerminalSession
              key={tab.id}
              sessionId={tab.id}
              revision={tab.revision}
              cwd="."
              active={tab.id === activeTab.id}
              onConnectionChange={(state) => updateConnection(tab.id, state)}
            />
          ))}
        </div>
      </PageFill>
    </TerminalShell>
  );
}

function StatusDot({ state }: { state: ConnectionState }) {
  return (
    <span className={cn(
      "inline-flex h-2 w-2 shrink-0 rounded-pill",
      state === "connected" ? "bg-success" : state === "error" ? "bg-destructive" : state === "closed" ? "bg-muted-foreground" : "bg-warning",
    )} />
  );
}

function TerminalShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      {children}
    </div>
  );
}

function TerminalNotice({
  icon,
  title,
  detail,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  detail: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center rounded-lg border border-border/60 bg-muted/30 p-6">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-background text-muted-foreground shadow-card">
          {icon}
        </span>
        <div>
          <h2 className="font-heading text-h3">{title}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{detail}</p>
        </div>
        {action}
      </div>
    </div>
  );
}
