/**
 * A computer's page (/computers/:id): everything about one machine agents work on.
 *
 * - Header: provider mark, name, kind (Daytona v2, Daytona, E2B, This server), live status and the
 *   lifecycle actions its status allows (Start, Stop / Hibernate / Pause, Restart, Reset, Recreate),
 *   Edit and Delete (Remove from Polpo when its machine was deleted at the provider).
 * - Tiles: last use, uptime, when it stops or hibernates by itself, what was spent on it.
 * - Below, tabs (the selected one in the URL: ?tab=live|terminal|files|disk|activity|settings; the
 *   heavy ones load only when opened):
 *   - Live (Daytona v2): its desktop over VNC (the agents' headed browsers), view-only while the agent
 *     holds it; Take control / Give back, the agents waiting for a person; desktop commands
 *     (screenshot, click, type, keys, open a URL) while the person holds it.
 *   - Terminale (remote): an interactive shell on the machine (xterm over the provider's PTY); kept
 *     connected once opened while other tabs are shown.
 *   - File (remote): browse, preview, upload, download, move, delete, disk usage, volumes.
 *   - Disco (remote): what fills its disk, «Pulisci file temporanei»; «Esegui comando» (admins).
 *   - Attività: recent activity (status changes, wakes, rotations, errors, operator actions), the
 *     agent harness sessions on it and the recent task runs that used it.
 *   - Impostazioni: agents using it, machine (image, region, size, ids, dates), lifecycle, snapshots
 *     (Daytona v2), network and egress (live Tailscale status), SSH through the tailnet.
 *     Lifecycle, network, egress and size are edited with the computer's form.
 * Live: `computer:changed` for this computer reloads it (from the cached state).
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useAgents, useEvents } from "@polpo-ai/react";
import { Activity, ArrowLeft, FolderOpen, HardDrive, Loader2, Monitor, Pencil, RefreshCw, Server, Settings2, SquareTerminal, Trash2, type LucideIcon } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ACTION_META, PRIMARY_ACTIONS, actionLabel } from "@/components/computers/computer-actions";
import { ComputerConfirmDialog } from "@/components/computers/computer-confirm-dialog";
import { ComputerDialog } from "@/components/computers/computer-dialog";
import { ComputerLoginsSection } from "@/components/computers/computer-logins-section";
import { EgressBadge } from "@/components/computers/egress-badge";
import { StatusBadge } from "@/components/computers/status-badge";
import { BrandIcon } from "@/components/shared/brand-icon";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { EngineBadge } from "@/components/shared/run-context";
import { EngineMark, RunModelWithEngine } from "@/components/shared/model-with-engine";
import { StatValue } from "@/components/shared/stat-value";
import { useComputerActions } from "@/hooks/use-computer-actions";
import type { HarnessSession } from "@/lib/harnesses-api";
import { agentEngineId, computerBrand, formatMs, formatUsd } from "@/lib/run-context";
import { NETWORK_MODES } from "@/lib/sandbox-api";
import {
  DEFAULT_DESKTOP_SIZE, EGRESS_POLICY_LABELS, STATUS_SHORT_LABELS, availableActions, computersApi, concurrencyFull, concurrencyText, formatBytes, formatLastUsed, formatUptime, kindLabel, sshAddressOf, stopLabel,
  type Computer, type ComputerDetail, type ComputerEgress,
} from "@/lib/computers-api";
import { cn } from "@/lib/utils";
import { agentWorking } from "@/lib/computer-operator-utils";
import { PageScroll } from "@/components/layout/page-scroll";

// the heavy tabs load only when opened
const LazyLivePanel = lazy(() => import("@/components/computers/computer-live-panel").then((m) => ({ default: m.ComputerLivePanel })));
const LazyDesktopTab = lazy(() => import("@/components/computers/computer-desktop-tab").then((m) => ({ default: m.ComputerDesktopTab })));
const LazyTerminalTab = lazy(() => import("@/components/computers/computer-terminal-tab").then((m) => ({ default: m.ComputerTerminalTab })));
const LazyFilesTab = lazy(() => import("@/components/computers/computer-files-tab").then((m) => ({ default: m.ComputerFilesTab })));
const LazyDiskPanel = lazy(() => import("@/components/computers/computer-disk-panel").then((m) => ({ default: m.ComputerDiskPanel })));
const LazyExecBox = lazy(() => import("@/components/computers/computer-disk-panel").then((m) => ({ default: m.ComputerExecBox })));
const LazySshTab = lazy(() => import("@/components/computers/computer-ssh-tab").then((m) => ({ default: m.ComputerSshTab })));

type ComputerTab = "live" | "terminal" | "files" | "disk" | "activity" | "settings";
const TAB_META: Record<ComputerTab, { label: string; icon: LucideIcon }> = {
  live: { label: "Live", icon: Monitor },
  terminal: { label: "Terminale", icon: SquareTerminal },
  files: { label: "File", icon: FolderOpen },
  disk: { label: "Disco", icon: HardDrive },
  activity: { label: "Attività", icon: Activity },
  settings: { label: "Impostazioni", icon: Settings2 },
};

/** The tabs a computer has: Live on Daytona v2, the machine's tabs on a remote computer with a machine. */
function computerTabs(c: Pick<Computer, "kind" | "status" | "providerApi">): ComputerTab[] {
  // an SSH machine has a terminal, files and a disk too (over SSH); never a live view of a Daytona v2 VM
  const remote = c.kind === "daytona" || c.kind === "e2b" || c.kind === "ssh";
  return [
    ...(c.kind === "daytona" && c.providerApi === "v2" && c.status !== "deleted" ? ["live" as const] : []),
    ...(remote && c.status !== "deleted" ? ["terminal" as const, "files" as const] : []),
    ...(remote && c.status !== "deleted" && c.status !== "missing" ? ["disk" as const] : []),
    "activity", "settings",
  ];
}

const TabLoading = () => <div className="flex justify-center p-6"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>;

const COMPUTER_EVENTS = ["computer:changed"];

function Section({ title, action, children, testId, className }: { title: string; action?: ReactNode; children: ReactNode; testId?: string; className?: string }) {
  return (
    <section className={cn("min-w-0 rounded-card border bg-card p-4", className)} data-testid={testId}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="font-heading text-h3">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Rows({ rows }: { rows: Array<[string, ReactNode] | false | undefined> }) {
  const shown = rows.filter((r): r is [string, ReactNode] => !!r);
  return (
    <dl className="grid grid-cols-[minmax(6.5rem,auto)_1fr] gap-x-3 gap-y-1.5 text-xs">
      {shown.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

const Empty = ({ children }: { children: ReactNode }) => <p className="text-xs text-muted-foreground">{children}</p>;

/** "in 12 min", "now", "3 h ago". */
function relative(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "—";
  const ms = Date.parse(iso) - now;
  if (ms <= 0) return formatLastUsed(iso, now);
  const minutes = Math.round(ms / 60_000);
  return minutes < 1 ? "in a moment" : minutes < 60 ? `in ${minutes} min` : `in ${Math.round(minutes / 60)} h`;
}

const date = (iso: string | undefined) => (iso ? new Date(iso).toLocaleString() : "—");
const size = (mb: number) => (mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GB` : `${mb} MB`);

function sessionTokens(s: HarnessSession): number | undefined {
  if (!s.tokens) return undefined;
  return s.tokens.input + s.tokens.output + s.tokens.cacheRead + s.tokens.cacheWrite;
}

const compact = (n: number | undefined) => (n === undefined ? "—" : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function SessionsList({ sessions }: { sessions: HarnessSession[] }) {
  if (!sessions.length) return <Empty>No agent harness session has run here (Claude Code and Codex agents keep theirs on their computer).</Empty>;
  return (
    <ul className="divide-y" data-testid="computer-sessions">
      {sessions.map((s) => {
        const ended = !s.live ? s.updatedAt : undefined;
        const duration = s.createdAt ? Date.parse(s.updatedAt) - Date.parse(s.createdAt) : undefined;
        return (
          <li key={s.key} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-2 text-xs first:pt-0 last:pb-0">
            <EngineMark engine={s.harness} size={14} className="font-medium" />
            <Link to={`/agents/${encodeURIComponent(s.agent)}`} className="truncate hover:underline">{s.agent}</Link>
            {s.taskId
              ? <Link to={`/tasks/${encodeURIComponent(s.taskId)}`} className="truncate text-muted-foreground hover:underline">task {s.taskId.slice(0, 8)}</Link>
              : <span className="text-muted-foreground">chat</span>}
            <span className={s.live ? "text-status-running" : s.state === "error" ? "text-destructive" : "text-muted-foreground"}>{s.live ? "running" : s.state}</span>
            <span className="ml-auto flex shrink-0 flex-wrap items-center gap-x-3 tabular-nums text-muted-foreground">
              <span title={s.createdAt ? `Started ${date(s.createdAt)}` : undefined}>{s.createdAt ? `started ${formatLastUsed(s.createdAt)}` : ""}</span>
              {ended && <span title={`Last activity ${date(ended)}`}>ended {formatLastUsed(ended)}</span>}
              {duration !== undefined && duration > 0 && <span>{formatMs(duration)}</span>}
              <span>{s.turns} turn{s.turns === 1 ? "" : "s"}</span>
              <span title="Tokens (input + output + cache)">{compact(sessionTokens(s))} tok</span>
              <span className="text-foreground">{formatUsd(s.costUsd) ?? "—"}</span>
            </span>
            {s.lastError && <p className="basis-full text-destructive">{s.lastError}</p>}
          </li>
        );
      })}
    </ul>
  );
}

const RUN_STATUS_TONE: Record<string, string> = { done: "text-success", failed: "text-destructive", killed: "text-destructive", running: "text-status-running" };

function RunsList({ runs }: { runs: ComputerDetail["runs"] }) {
  if (!runs.length) return <Empty>No task has run on it yet.</Empty>;
  return (
    <ul className="divide-y" data-testid="computer-runs">
      {runs.map((r) => (
        <li key={`${r.taskId}:${r.runId}`} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-2 text-xs first:pt-0 last:pb-0">
          <Link to={`/tasks/${encodeURIComponent(r.taskId)}`} className="min-w-0 max-w-full truncate font-medium hover:underline sm:max-w-[18rem]">{r.taskTitle}</Link>
          {r.agent && <Link to={`/agents/${encodeURIComponent(r.agent)}`} className="hover:underline">{r.agent}</Link>}
          <RunModelWithEngine run={r} pretty compact size={12} className="text-muted-foreground" testId="computer-run-model" />
          <span className={RUN_STATUS_TONE[r.status] ?? "text-muted-foreground"}>{r.status}</span>
          <span className="ml-auto flex shrink-0 items-center gap-x-3 tabular-nums text-muted-foreground">
            <span title={date(r.startedAt)}>{formatLastUsed(r.startedAt)}</span>
            {r.durationMs !== undefined && <span>{formatMs(r.durationMs)}</span>}
            {r.tokens !== undefined && <span>{compact(r.tokens)} tok</span>}
            <span className="text-foreground">{formatUsd(r.costUsd) ?? "—"}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function ActivityList({ activity }: { activity: ComputerDetail["activity"] }) {
  if (!activity.length) return <Empty>Nothing recorded yet: starts, stops, hibernations, wakes and errors show here.</Empty>;
  return (
    <ol className="space-y-1.5" data-testid="computer-activity">
      {activity.map((a, i) => (
        <li key={`${a.at}:${i}`} className="flex min-w-0 gap-3 text-xs">
          <span className="w-20 shrink-0 tabular-nums text-muted-foreground" title={date(a.at)}>{formatLastUsed(a.at)}</span>
          {a.kind === "status" ? (
            <span className={cn("min-w-0", (a.status === "error" || a.status === "deleted") && "text-destructive")}>
              {a.from ? `${STATUS_SHORT_LABELS[a.from] ?? a.from} → ` : ""}{a.status ? STATUS_SHORT_LABELS[a.status] ?? a.status : ""}
              {a.message ? <span className="text-muted-foreground">: {a.message}</span> : null}
            </span>
          ) : (
            <span className={cn("min-w-0", a.level === "warn" ? "text-warning" : "text-muted-foreground")}>{a.message}</span>
          )}
        </li>
      ))}
    </ol>
  );
}

function EgressRows({ computer, egress }: { computer: Computer; egress: ComputerEgress | null | undefined }) {
  const network = computer.network
    ? `${NETWORK_MODES.find((m) => m.id === computer.network!.mode)?.label ?? computer.network.mode}${computer.network.allow?.length ? `: ${computer.network.allow.join(", ")}` : ""}`
    : "Inherited (the agent's or the instance's rule)";
  const route = !computer.egress
    ? "Direct"
    : computer.kind === "host" ? `Through the ${computer.egress} proxy` : `Through the ${computer.egress} proxy, via Tailscale in its VM`;
  const remoteEgress = !!computer.egress && computer.kind !== "host";
  const tunnel = egress?.tunnel;
  const summary = computer.egressStatus;
  // the live check when there is one, else the server's last check (the computer's view)
  const state = tunnel ?? (summary?.state ? summary : undefined);
  return (
    <Rows rows={[
      ["Network", network],
      [remoteEgress ? "Egress" : "Browser egress", route],
      remoteEgress && ["Uscita", computer.egressMode === "full" ? "Tutto il computer (harness, shell, git, npm, script, browser)" : "Solo browser"],
      remoteEgress && ["Se il proxy non risponde", `${EGRESS_POLICY_LABELS[egress?.failurePolicy ?? summary?.failurePolicy ?? (computer.egressMode === "full" ? "block" : "direct")]}${computer.egressFailurePolicy ? "" : " (predefinito)"}`],
      remoteEgress && computer.egressMode === "full" && !!computer.egressDirect?.length && ["Domini diretti", <span data-testid="computer-egress-direct-row">{computer.egressDirect.join(", ")}
        {tunnel?.direct && <span className="ml-1.5 text-xs text-muted-foreground tabular-nums">({tunnel.direct.addresses} indirizzi{tunnel.direct.unresolved?.length ? `, non risolti: ${tunnel.direct.unresolved.join(", ")}` : ""})</span>}</span>],
      remoteEgress && !!state && ["Stato", <span className="inline-flex flex-wrap items-center gap-1.5"><EgressBadge status={{ mode: state.mode, state: state.state, exitIp: state.exitIp, checkedAt: state.checkedAt }} />
        {state.exitIp && <span className="text-xs text-muted-foreground tabular-nums">esce da {state.exitIp}</span>}</span>],
      remoteEgress && !!state?.error && ["Problema uscita", <span className="text-destructive">{state.error}</span>],
      !!computer.egress && egress !== undefined && ["Now", egress === null ? "Could not be checked" : egress.effective ?? egress.note ?? "—"],
      !!egress?.tailnet && ["Tailnet", `${egress.tailnet}${egress.node ? ` as ${egress.node}` : ""}${egress.path ? `, path ${egress.path}` : ""}`],
      !!egress?.checkedAt && ["Checked", formatLastUsed(egress.checkedAt)],
      !!egress?.error && ["Problem", <span className="text-destructive">{egress.error}</span>],
    ]} />
  );
}

export function ComputerDetailPage() {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [computer, setComputer] = useState<ComputerDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [egress, setEgress] = useState<ComputerEgress | null | undefined>(undefined);
  const { agents } = useAgents();
  const agentEngines = useMemo(
    () => Object.fromEntries(agents.map((a) => [a.name, agentEngineId((a as { engine?: unknown }).engine)])),
    [agents],
  );

  const load = useCallback(async (live = true, fresh = false) => {
    try {
      const d = await computersApi.detail(id, fresh && live);
      setComputer(d);
      setError(null);
      setNotFound(false);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "NOT_FOUND") setNotFound(true);
      else setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { setLoading(true); void load(); }, [load]);

  // a remote computer's egress as seen from its VM (never starts it)
  const egressName = computer?.egress;
  const remote = computer?.kind === "daytona" || computer?.kind === "e2b" || computer?.kind === "ssh";
  // a machine Polpo makes and recreates (not an SSH machine of yours): sign-in copy, snapshots, the tailnet SSH
  const managed = computer?.kind === "daytona" || computer?.kind === "e2b";
  useEffect(() => {
    if (!egressName || !remote) { setEgress(undefined); return; }
    let alive = true;
    void computersApi.egress(id).then((e) => { if (alive) setEgress(e); }).catch(() => { if (alive) setEgress(null); });
    return () => { alive = false; };
  }, [id, egressName, remote, computer?.status, computer?.egressMode, computer?.egressFailurePolicy, computer?.egressStatus?.state]);

  // live: a change of this computer reloads it from the cached state
  const { events } = useEvents(COMPUTER_EVENTS, 20);
  const latest = events.at(-1);
  const [handled, setHandled] = useState(latest?.id);
  useEffect(() => {
    if (!latest || handled === latest.id) return;
    setHandled(latest.id);
    if ((latest.data as { id?: string } | undefined)?.id === id) void load(false);
  }, [latest, handled, id, load]);

  // the selected tab lives in the URL (?tab=), so links and Back work; ?live=1 (the MCP card's link) opens Live
  const [searchParams, setSearchParams] = useSearchParams();
  const tabs = computer ? computerTabs(computer) : [];
  const asked = (searchParams.get("tab") ?? (searchParams.get("live") === "1" ? "live" : "")) as ComputerTab;
  const tab: ComputerTab = tabs.includes(asked) ? asked : tabs[0] ?? "activity";
  const selectTab = (value: string) => setSearchParams((params) => {
    const next = new URLSearchParams(params);
    next.set("tab", value);
    next.delete("live");
    return next;
  });
  // the terminal stays mounted once opened (its shell keeps its connection on other tabs)
  const [terminalVisited, setTerminalVisited] = useState(false);
  if (tab === "terminal" && !terminalVisited) setTerminalVisited(true);

  const { busy, pending, setPending, run, confirm } = useComputerActions({
    // live fields an answer leaves out are gone (a recovered computer is no longer broken)
    upsert: (c) => setComputer((cur) => (cur ? { ...cur, ...c, broken: c.broken } : cur)),
    drop: () => navigate("/computers"),
    refresh: async (live?: boolean) => { await load(live); },
  });

  if (loading && !computer) {
    return <div className="flex h-full items-center justify-center"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>;
  }
  if (notFound || !computer) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col items-center gap-3 p-8 text-center">
        <p className="font-medium">{notFound ? `There is no computer "${id}"` : error ?? "Could not load the computer"}</p>
        <Button variant="outline" asChild><Link to="/computers"><ArrowLeft className="h-4 w-4" /> Computers</Link></Button>
      </div>
    );
  }

  const c = computer;
  const actions = availableActions(c);
  const isBusy = busy === c.id;
  const verb = stopLabel(c);
  const refreshNow = async () => {
    setRefreshing(true);
    try { await load(true, true); } finally { setRefreshing(false); }
  };
  const snapshotsBytes = c.snapshots.filter((s) => s.status === "ready").reduce((sum, s) => sum + (s.diskBytes ?? 0) + (s.memoryBytes ?? 0), 0);
  const editButton = !c.builtin && (
    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setEditing(true)} aria-label={`Edit ${c.name}`}>
      <Pencil className="h-3.5 w-3.5" /> Edit
    </Button>
  );

  return (
    <PageScroll className="mx-auto max-w-6xl gap-4 p-4 pb-bottom-nav sm:p-6 lg:pb-6" data-testid="computer-page">
      <Link to="/computers" className="inline-flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ArrowLeft className="h-3.5 w-3.5" /> Computers
      </Link>

      <header className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border bg-muted/40">
            {c.kind === "host" ? <Monitor className="h-5 w-5" /> : c.kind === "ssh" ? <Server className="h-5 w-5" /> : <BrandIcon name={computerBrand({ kind: c.kind })} size={26} />}
          </div>
          <div className="min-w-0">
            <h1 className="font-heading text-h1 flex min-w-0 flex-wrap items-center gap-2 text-foreground">
              <span className="min-w-0 break-words">{c.name}</span>
              <StatusBadge computer={c} live className="text-caption" />
            </h1>
            <p className="text-small text-muted-foreground" data-testid="computer-kind">
              {kindLabel(c)}{c.builtin ? " · agents without a computer work here" : ` · ${c.id}`}{c.description ? ` · ${c.description}` : ""}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {actions.map((action) => {
            const Icon = ACTION_META[action].icon;
            const label = actionLabel(c, action);
            return (
              <Button key={action} size="sm" variant={PRIMARY_ACTIONS.has(action) ? "default" : "outline"} disabled={isBusy}
                onClick={() => void run(c, action)} aria-label={`${label} ${c.name}`}>
                {isBusy && action === actions[0] ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Icon className="h-3.5 w-3.5" />} {label}
              </Button>
            );
          })}
          <Button size="sm" variant="outline" onClick={() => void refreshNow()} disabled={refreshing} aria-label="Refresh status">
            <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
          </Button>
          {!c.builtin && (
            <Button size="sm" variant="ghost" className="text-destructive" disabled={isBusy} onClick={() => setPending({ computer: c, what: "delete" })}
              aria-label={c.status === "deleted" ? `Remove ${c.name} from Polpo` : `Delete ${c.name}`}>
              <Trash2 className="h-3.5 w-3.5" /> {c.status === "deleted" ? "Remove from Polpo" : "Delete"}
            </Button>
          )}
        </div>
      </header>

      {error && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">{error}</p>}
      {c.status === "deleted" && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm" role="status" data-testid="computer-deleted">
          <p className="font-medium text-destructive">Its machine was deleted at the provider{c.deletedAtProvider ? ` (found ${formatLastUsed(c.deletedAtProvider)})` : ""}.</p>
          <p className="text-muted-foreground">Recreate makes a new machine from its image (what the old one had is lost); or remove it from Polpo.</p>
        </div>
      )}
      {c.broken ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm" role="alert" data-testid="computer-broken">
          <p className="font-medium text-destructive">Its machine cannot start any more (since {formatLastUsed(c.broken.at)}): {c.broken.reason}</p>
          <p className="text-muted-foreground">
            Tasks that run on it are paused, without spending retries. Recreate from image makes a new machine and discards the broken snapshot{c.broken.snapshotName ? ` (${c.broken.snapshotName})` : ""}:
            its local disk and memory state are lost, its volumes are kept, and the paused tasks resume.
          </p>
        </div>
      ) : c.lastError && (c.status === "error" || c.status === "unreachable") && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">{c.lastError}</p>}
      {c.notice && c.status !== "deleted" && <p className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm text-warning" data-testid="computer-notice">{c.notice}</p>}
      {c.snapshotState && c.snapshotState !== "active" && (
        <p className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm text-warning">
          Snapshot {c.snapshotState}{c.snapshotState === "inactive" ? ": it is activated on the next start (a few minutes longer)" : ""}
        </p>
      )}

      <div className="grid grid-cols-2 gap-3 rounded-card border bg-card p-4 lg:grid-cols-4" data-testid="computer-stats">
        <StatValue size="sm" label="Last used" value={c.builtin ? "—" : formatLastUsed(c.lastUsedAt)} hint={c.lastUsedAt ? date(c.lastUsedAt) : undefined} />
        <StatValue size="sm" label="Uptime" value={formatUptime(c.uptimeMinutes)} hint="Time it ran (what the provider bills, roughly)" />
        {c.kind === "ssh" ? <StatValue size="sm" label="Idle stop" value="Never" hint="An SSH machine is always on: Polpo never stops it" /> : <StatValue size="sm" label={c.status === "running" ? `${verb === "Stop" ? "Stops" : verb === "Pause" ? "Pauses" : "Hibernates"} when idle` : "Idle stop"}
          value={c.status === "running" && c.idleStopAt ? relative(c.idleStopAt) : c.builtin ? "—" : `${c.lifecycle?.idleStopMinutes ?? 15} min`}
          hint={c.status === "running" ? `after ${c.lifecycle?.idleStopMinutes ?? 15} min without use` : c.builtin ? undefined : "after this long without use"} />}
        <StatValue size="sm" label="Spent on it" value={formatUsd(c.cost.totalUsd) ?? "$0"}
          hint={`task runs ${formatUsd(c.cost.runsUsd) ?? "$0"} · chats ${formatUsd(c.cost.chatSessionsUsd) ?? "$0"}`} />
      </div>

      <Tabs value={tab} onValueChange={selectTab} className="min-w-0 gap-3" data-testid="computer-tabs">
        <TabsList className="w-full max-w-full justify-start overflow-x-auto sm:w-fit">
          {tabs.map((t) => {
            const Icon = TAB_META[t].icon;
            return (
              <TabsTrigger key={t} value={t} data-testid={`computer-tab-${t}`}>
                <Icon /> {TAB_META[t].label}
              </TabsTrigger>
            );
          })}
        </TabsList>

        {tabs.includes("live") && (
          <TabsContent value="live" className="flex min-w-0 flex-col gap-4">
            <Suspense fallback={<TabLoading />}>
              <Section title="Live" testId="computer-live-section"
                action={<span className="text-caption text-muted-foreground">its desktop: watch, take control</span>}>
                <LazyLivePanel computerId={c.id} />
              </Section>
              <Section title="Comandi sul desktop" testId="computer-desktop-section"
                action={<span className="text-caption text-muted-foreground">schermata, clic, testo, URL: mentre hai il controllo</span>}>
                <LazyDesktopTab computerId={c.id} />
              </Section>
            </Suspense>
          </TabsContent>
        )}

        {tabs.includes("terminal") && terminalVisited && (
          // kept mounted once opened: an open shell keeps its connection while another tab is shown
          <TabsContent value="terminal" forceMount hidden={tab !== "terminal"} className="min-w-0">
            <Suspense fallback={<TabLoading />}>
              <Section title="Terminale" testId="computer-terminal-section"
                action={<span className="text-caption text-muted-foreground">una shell interattiva sul computer</span>}>
                <LazyTerminalTab computerId={c.id} agentBusy={agentWorking(c)} active={tab === "terminal"} />
              </Section>
            </Suspense>
          </TabsContent>
        )}

        {tabs.includes("files") && (
          <TabsContent value="files" className="min-w-0">
            <Suspense fallback={<TabLoading />}>
              <Section title="File" testId="computer-files-section">
                <LazyFilesTab computerId={c.id} />
              </Section>
            </Suspense>
          </TabsContent>
        )}

        {tabs.includes("disk") && (
          <TabsContent value="disk" className="flex min-w-0 flex-col gap-4">
            <Suspense fallback={<TabLoading />}>
              <Section title="Disco" testId="computer-disk-section"
                action={<span className="text-caption text-muted-foreground">cosa lo riempie, senza SSH</span>}>
                <LazyDiskPanel computerId={c.id} running={c.status === "running"} />
              </Section>
              <Section title="Esegui comando" testId="computer-exec-section"
                action={<span className="text-caption text-muted-foreground">solo admin · per una sessione usa Terminale</span>}>
                <LazyExecBox computerId={c.id} />
              </Section>
            </Suspense>
          </TabsContent>
        )}

        <TabsContent value="activity" className="flex min-w-0 flex-col gap-4">
          {!c.builtin && (
            <Section title="Activity" testId="computer-activity-section">
              <ActivityList activity={c.activity} />
            </Section>
          )}
          <Section title="Harness sessions" testId="computer-sessions-section"
            action={<Badge variant="secondary" className="text-micro">{c.sessions.length}</Badge>}>
            <SessionsList sessions={c.sessions} />
          </Section>
          <Section title="Recent task runs" testId="computer-runs-section"
            action={<Badge variant="secondary" className="text-micro">{c.runs.length}</Badge>}>
            <RunsList runs={c.runs} />
          </Section>
        </TabsContent>

        <TabsContent value="settings" className="min-w-0">
          <div className="grid min-w-0 gap-4 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-4">
              <Section title="Agents" testId="computer-agents-section">
                {c.agents.length ? (
                  <ul className="space-y-1.5 text-xs" data-testid="computer-agents">
                    {c.agents.map((a) => (
                      <li key={a.name} className="flex min-w-0 items-center gap-1.5">
                        <AgentAvatar name={a.name} size="xs" />
                        <EngineBadge engine={agentEngines[a.name]} size={12} />
                        <Link to={`/agents/${encodeURIComponent(a.name)}`} className="truncate hover:underline">{a.name}</Link>
                        {!c.builtin && <span className="ml-auto shrink-0 text-muted-foreground">{a.isDefault ? "default" : "may use"}</span>}
                      </li>
                    ))}
                  </ul>
                ) : <Empty>No agent uses it: give it to one in the agent's Computer tab.</Empty>}
              </Section>

              {!c.builtin && (
                <Section title="Esecuzioni in parallelo su questo computer" action={editButton} testId="computer-concurrency">
                  <Rows rows={[
                    ["Massimo", c.maxConcurrentRuns
                      ? `${c.maxConcurrentRuns} insieme, sommando tutti gli agenti`
                      : "senza limite (vale solo il massimo di ogni agente)"],
                    ["In esecuzione ora", (
                      <span className={cn(concurrencyFull(c) ? "text-warning" : undefined)} data-testid="computer-concurrency-now">
                        {concurrencyText(c)}{concurrencyFull(c) ? " · al massimo: i nuovi task aspettano in coda" : ""}
                      </span>
                    )],
                    !!c.concurrency?.agents.length && ["Per agente", c.concurrency.agents.map((a) => `${a.name} ${a.running}`).join(" · ")],
                  ]} />
                </Section>
              )}

              {c.kind === "ssh" && (
                <Section title="Machine" action={editButton} testId="computer-machine">
                  <Rows rows={[
                    ["Provider", kindLabel(c)],
                    ["Address", <span className="font-mono">{sshAddressOf(c) ?? "?"}</span>],
                    ["Private key", c.connection ? `vault ${c.connection.keyRef.owner} · ${c.connection.keyRef.service}` : "?"],
                    ["Host key", c.connection?.hostKey ? <span className="break-all font-mono">{c.connection.hostKey}</span> : "remembered on the first connection"],
                    ["Desktop", `${c.desktop?.size ?? DEFAULT_DESKTOP_SIZE} · XFCE (installed with apt on first use)`],
                    ["Always on", "Polpo never stops, resets or deletes anything on it; Delete only forgets it"],
                    !!c.createdAt && ["Created", date(c.createdAt)],
                    !!c.updatedAt && ["Updated", date(c.updatedAt)],
                  ]} />
                </Section>
              )}

              {!c.builtin && c.kind !== "ssh" && (
                <Section title="Machine" action={editButton} testId="computer-machine">
                  <Rows rows={[
                    ["Provider", kindLabel(c)],
                    !!c.imageRef && ["Computer image", (
                      <span className="flex flex-col gap-0.5" data-testid="computer-registry-image">
                        <span>
                          <Link className="underline" to={`/computers/images/${encodeURIComponent(c.imageRef.image)}`}>{c.registryImage?.name ?? c.imageRef.image}</Link>
                          {" "}<span className="font-mono">{c.registryImage?.version ?? c.imageRef.version ?? "?"}</span>
                          {c.imageRef.version ? " (pinned)" : " (latest)"}
                          {c.registryImage?.build ? ` · ${c.registryImage.build.status}` : ""}
                        </span>
                        {c.registryImage?.newer && <span className="text-info" data-testid="computer-image-newer">Version {c.registryImage.newer} is published: point the computer at it and Reset to use it</span>}
                        {c.registryImage?.warning && <span className="text-warning" data-testid="computer-image-warning">{c.registryImage.warning}</span>}
                      </span>
                    )],
                    ["Made from", c.machine?.snapshot ? `snapshot ${c.machine.snapshot}` : c.machine?.image ? `image ${c.machine.image}` : c.machine?.template ? `template ${c.machine.template}` : "the provider's default"],
                    !!c.machine?.region && ["Region", c.machine.region],
                    ["Size", c.machine?.resources && (c.machine.resources.cpus || c.machine.resources.memoryMb || c.machine.resources.diskMb)
                      ? [c.machine.resources.cpus ? `${c.machine.resources.cpus} CPU` : "", c.machine.resources.memoryMb ? `${size(c.machine.resources.memoryMb)} memory` : "", c.machine.resources.diskMb ? `${size(c.machine.resources.diskMb)} disk` : ""].filter(Boolean).join(" · ")
                      : "the image's or the provider's"],
                    c.kind !== "host" && ["Desktop", `${c.desktop?.size ?? DEFAULT_DESKTOP_SIZE} · XFCE`],
                    ["Machine id", c.remoteId ? <span className="font-mono">{c.remoteId}</span> : c.status === "hibernated" ? "none while it hibernates" : "none yet"],
                    !!c.createdAt && ["Created", date(c.createdAt)],
                    !!c.updatedAt && ["Updated", date(c.updatedAt)],
                  ]} />
                </Section>
              )}

              {!c.builtin && c.kind !== "ssh" && (
                <Section title="Lifecycle" action={editButton} testId="computer-lifecycle">
                  <Rows rows={[
                    ["When idle", `${verb === "Stop" ? "Stops" : verb === "Pause" ? "Pauses" : "Hibernates"} after ${c.lifecycle?.idleStopMinutes ?? 15} min without use`],
                    !!c.lifecycle?.autoArchiveDays && ["Archive", `after ${c.lifecycle.autoArchiveDays} d stopped`],
                    c.status === "running" && !!c.runningSince && ["Running since", date(c.runningSince)],
                    !!c.timeoutAt && ["VM wall clock", `${date(c.timeoutAt)} (rotated before, through a snapshot)`],
                    !!c.hibernate && ["Safety snapshot", `every ${c.hibernate.safetySnapshotHours} h while it runs`],
                    ["Never deleted", "only Reset and Delete remove its machine"],
                  ]} />
                </Section>
              )}

              {managed && !!c.logins && (
                <Section title="Accessi conservati" action={editButton} testId="computer-logins-section">
                  <ComputerLoginsSection key={`${c.id}:${c.logins.at ?? ""}`} computer={c} />
                </Section>
              )}

              {c.providerApi === "v2" && (
                <Section title="Snapshots" testId="computer-snapshots"
                  action={<span className="text-caption text-muted-foreground">{c.snapshots.length}{c.hibernate ? ` · keeps ${c.hibernate.keepSnapshots}` : ""}{snapshotsBytes ? ` · ${formatBytes(snapshotsBytes)}` : ""}</span>}>
                  {c.snapshots.length ? (
                    <ul className="space-y-1.5 text-xs">
                      {c.snapshots.map((s) => (
                        <li key={s.id} className="flex min-w-0 items-center gap-2" title={s.name}>
                          <span className="tabular-nums">{formatLastUsed(s.at)}</span>
                          <span className="truncate text-muted-foreground">
                            {[s.memoryBytes !== undefined ? `${formatBytes(s.memoryBytes)} memory` : "", s.diskBytes !== undefined ? `${formatBytes(s.diskBytes)} disk` : ""].filter(Boolean).join(" + ")}
                          </span>
                          <span className={cn("ml-auto shrink-0", s.status === "ready" ? "text-success" : "text-warning")}>{s.status}</span>
                        </li>
                      ))}
                    </ul>
                  ) : <Empty>No snapshot: it gets one when it hibernates (memory and disk; storage is billed).</Empty>}
                </Section>
              )}
            </div>

            <div className="flex min-w-0 flex-col gap-4">
              {!c.builtin && (
                <Section title="Network and egress" action={editButton} testId="computer-network">
                  <EgressRows computer={c} egress={egress} />
                </Section>
              )}

              {managed && c.status !== "deleted" && (
                <Section title="SSH tramite tailnet" testId="computer-ssh-section"
                  action={<span className="text-caption text-muted-foreground">spento di default</span>}>
                  <Suspense fallback={<TabLoading />}>
                    <LazySshTab computerId={c.id} />
                  </Suspense>
                </Section>
              )}

              {c.builtin && (
                <Section title="This server">
                  <p className="text-xs text-muted-foreground">
                    Agents without a computer work here, in the sandbox set in <Link to="/config?section=sandbox" className="underline">Settings → Sandbox</Link>.
                  </p>
                </Section>
              )}
            </div>
          </div>
        </TabsContent>
      </Tabs>

      {editing && (
        <ComputerDialog
          open
          onOpenChange={(open) => { if (!open) setEditing(false); }}
          editing={c}
          existingIds={[c.id]}
          onSaved={(saved) => { setComputer((cur) => (cur ? { ...cur, ...saved } : cur)); void load(false); }}
        />
      )}
      <ComputerConfirmDialog pending={pending} onCancel={() => setPending(null)} onConfirm={() => void confirm()} />
    </PageScroll>
  );
}
