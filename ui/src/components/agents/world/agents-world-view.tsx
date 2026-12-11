/**
 * The Agents page's 3D views — "Office" (every agent at its desk, by team) and "Activity map" (the
 * whole instance as one world: computers, connectors, deliveries, costs) — driven by the live
 * events. Loaded lazily (three.js stays out of the main bundle). The scenes take their colours from
 * the theme tokens and are redrawn when the look changes.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useEvents, useCostSummary, type AgentConfig } from "@polpo-ai/react";
import { Activity, Gauge, MessagesSquare, PackageCheck, Sparkles, Hand, Coins } from "lucide-react";
import { useAgentsPage } from "@/components/agents/agents-page-context";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { useComputers } from "@/hooks/use-computers";
import { useInstanceBranding, productName, productTagline } from "@/lib/branding";
import { brandLogoCandidates } from "@/lib/brand-logo";
import { useResolvedAppearance } from "@/lib/appearance";
import { agentColor } from "@/lib/agent-colors";
import { config } from "@/lib/config";
import { cn } from "@/lib/utils";
import { readSceneTheme, watchTheme, agentToken, type SceneTheme } from "./scene-theme";
import {
  CATEGORY_LABEL, PACE_LABEL, applyEvents, computerOfRun, emptyWorld, formatTokens, pace, seedFromProcesses, snapshot, syncTokens,
  type RunView, type WorldSnapshot, type WorldState,
} from "./world-model";
import { MapScene, CAT_TOKEN, type Board, type MapAgent, type MapComputer } from "./map-scene";
import { OfficeScene, type DeskStatus, type OfficeTeam } from "./office-scene";

export type WorldMode = "office" | "map";

/** The events the views listen to. */
const WORLD_EVENTS = ["agent:spawned", "agent:activity", "agent:finished", "agent:message", "task:question", "task:outcome", "computer:changed"];

function avatarUrl(path: string | undefined): string | undefined {
  return path ? `${config.baseUrl || ""}/api/v1/files/read?path=${encodeURIComponent(path)}` : undefined;
}

function usd(x: number, digits = 2): string {
  return `$${x.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** The look as the scenes need it, re-read when the theme changes. */
function useSceneTheme(): SceneTheme | null {
  const [theme, setTheme] = useState<SceneTheme | null>(() => (typeof document === "undefined" ? null : readSceneTheme()));
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = watchTheme(() => { clearTimeout(t); t = setTimeout(() => setTheme(readSceneTheme()), 120); });
    return () => { clearTimeout(t); off(); };
  }, []);
  return theme;
}

function agentRgb(theme: SceneTheme, a: Pick<AgentConfig, "name" | "identity">) {
  return theme.rgb[agentToken(agentColor(a.name, (a.identity as { color?: unknown } | undefined)?.color).index)];
}

export default function AgentsWorldView({ mode }: { mode: WorldMode }) {
  const { state } = useAgentsPage();
  const { teams, agents, processes } = state;
  const theme = useSceneTheme();
  const { events } = useEvents(WORLD_EVENTS, 300);
  const { computers } = useComputers({ live: false });
  const { summary } = useCostSummary({ range: "today" });
  const branding = useInstanceBranding();
  const { dark } = useResolvedAppearance();
  const logoUrl = brandLogoCandidates(branding, dark)[0];
  const name = productName(branding);
  const tagline = productTagline(branding);

  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sceneRef = useRef<MapScene | OfficeScene | null>(null);
  const worldRef = useRef<WorldState>(emptyWorld());
  const [snap, setSnap] = useState<WorldSnapshot>(() => snapshot(emptyWorld()));
  const [selected, setSelected] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // the live model: processes on open, then the events
  const titles = useMemo(() => new Map<string, string>(), []);
  useEffect(() => {
    const w = worldRef.current;
    seedFromProcesses(w, processes, Date.now());
    syncTokens(w, processes);
    setSnap(snapshot(w));
  }, [processes]);
  useEffect(() => {
    const ordered = [...events].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    if (applyEvents(worldRef.current, ordered, titles)) setSnap(snapshot(worldRef.current));
  }, [events, titles]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 2000); return () => clearInterval(t); }, []);

  const world = snap;
  const runs = snap.runs;
  const p = pace(snap, runs.length, agents.length, now);

  // scene inputs
  const mapAgents = useMemo<MapAgent[]>(() => (theme ? agents.map((a) => ({ name: a.name, color: agentRgb(theme, a), avatarUrl: avatarUrl(a.identity?.avatar) })) : []), [agents, theme]);
  const mapComputers = useMemo<MapComputer[]>(() => computers.filter((c) => c.status !== "deleted" && c.status !== "archived").map((c) => ({ id: c.id, name: c.name, kind: c.kind, status: c.status })), [computers]);
  const officeTeams = useMemo<OfficeTeam[]>(() => {
    if (!theme) return [];
    const seen = new Set<string>();
    const out: OfficeTeam[] = teams.map((t) => ({ name: t.name, agents: t.agents.map((a) => { seen.add(a.name); return { name: a.name, color: agentRgb(theme, a), avatarUrl: avatarUrl(a.identity?.avatar) }; }) }));
    const rest = agents.filter((a) => !seen.has(a.name));
    if (rest.length) out.push({ name: "No team", agents: rest.map((a) => ({ name: a.name, color: agentRgb(theme, a), avatarUrl: avatarUrl(a.identity?.avatar) })) });
    return out;
  }, [teams, agents, theme]);
  const defaultComputer = useMemo(() => new Map(agents.map((a) => [a.name, (a as AgentConfig & { defaultComputer?: string }).defaultComputer])), [agents]);

  // mount the scene (again when the mode or the look changes)
  useEffect(() => {
    const host = hostRef.current, cv = canvasRef.current;
    if (!host || !cv || !theme) return;
    const sub = `Polpo instance · ${agents.length} agent${agents.length === 1 ? "" : "s"}`;
    const scene = mode === "map"
      ? new MapScene(cv, host, { theme, agents: mapAgents, computers: mapComputers, instanceName: name, instanceSub: sub, logoUrl }, (id) => setSelected((s) => (id && s !== id ? id : null)))
      : new OfficeScene(cv, host, { theme, teams: officeTeams, instanceName: name, instanceSub: tagline, logoUrl }, (id) => setSelected((s) => (id && s !== id ? id : null)));
    sceneRef.current = scene;
    worldRef.current.cues = [];
    return () => { scene.dispose(); sceneRef.current = null; };
    // the scene is fed below; it is rebuilt only for the mode and the look
  }, [mode, theme]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { const s = sceneRef.current; if (s instanceof MapScene) s.setAgents(mapAgents); }, [mapAgents]);
  useEffect(() => { const s = sceneRef.current; if (s instanceof MapScene) s.setComputers(mapComputers); }, [mapComputers]);
  useEffect(() => { const s = sceneRef.current; if (s instanceof OfficeScene) s.setTeams(officeTeams); }, [officeTeams]);
  useEffect(() => { const s = sceneRef.current; if (s instanceof MapScene) s.follow(selected); else if (s instanceof OfficeScene) s.select(selected); }, [selected, mode]);

  // feed the scene: runs, statuses, cues
  useEffect(() => {
    const s = sceneRef.current; if (!s) return;
    const cues = worldRef.current.cues.splice(0);
    if (s instanceof MapScene) {
      s.syncRuns(runs.map((r) => ({
        taskId: r.taskId, agent: r.agent, title: r.title, asking: r.asking,
        computerId: computerOfRun(r, computers, defaultComputer.get(r.agent)),
        lastCat: r.rows[0]?.cat ?? null, lastText: r.rows[0]?.text, lastTool: r.rows[0]?.tool,
      })));
      s.play(cues);
      s.setPace(p);
    } else {
      const st = new Map<string, DeskStatus>();
      for (const r of runs) {
        const prev = st.get(r.agent);
        const row = r.rows[0];
        const next: DeskStatus = { state: r.asking ? "asking" : "working", code: row?.tool ?? "run", text: row?.text ?? (r.title || "starts working"), cat: row?.cat, runs: (prev?.runs ?? 0) + 1 };
        if (!prev || next.state === "asking") st.set(r.agent, next); else prev.runs += 1;
      }
      s.setStatuses(st);
      s.play(cues);
    }
  }, [snap, mode]); // eslint-disable-line react-hooks/exhaustive-deps

  // the scoreboard: today's real numbers from the costs page
  useEffect(() => {
    const s = sceneRef.current;
    if (!(s instanceof MapScene) || !summary) return;
    const t = summary.totals;
    const board: Board = {
      title: "Costs and tokens", subtitle: "today · live from the Costs page",
      columns: [
        { label: "Tokens", value: formatTokens(t.tokens + t.subscription.tokens), sub: "read and written by the models", token: "foreground" },
        { label: "Subscriptions", value: `≈ ${usd(t.subscription.listUsd, 0)}`, sub: "list price, not billed", token: "chart-4" },
        { label: "Computers", value: usd(t.computeEstimateUsd), sub: "estimate, uptime × rate", token: "success" },
        { label: "Metered", value: usd(t.meteredUsd), sub: "pay-as-you-go spend", token: "warning" },
      ],
      foot: summary.budget ? `monthly budget: ${usd(summary.budget.spentUsd)} of ${usd(summary.budget.budgetUsd)}` : "subscriptions are not billed spend; computers are an estimate",
    };
    s.setBoard(board);
  }, [summary, mode, theme]);

  const selectedRun = selected ? runs.find((r) => r.agent === selected) : undefined;
  const selectedAgent = selected ? agents.find((a) => a.name === selected) : undefined;
  const t = summary?.totals;

  return (
    <div className="relative flex min-h-[28rem] flex-1 overflow-hidden rounded-card border bg-card">
      <div ref={hostRef} className="absolute inset-0">
        <canvas ref={canvasRef} className="block h-full w-full" aria-label={mode === "map" ? "Activity map" : "Office"} />
      </div>

      {/* pace */}
      <div className="pointer-events-none absolute left-3 top-3 flex max-w-[calc(100%-1.5rem)] flex-wrap gap-2">
        <Chip icon={Gauge} label="Pace" value={`${PACE_LABEL[p.level]} · ${Math.round(p.energy * 100)}%`} tone={p.level === "turbo" ? "warning" : p.level === "calm" ? "muted" : "primary"} />
        <Chip icon={Sparkles} label="Efficacy" value={`${Math.round(p.efficacy * 100)}%`} tone={p.efficacy > 0.75 ? "success" : p.efficacy > 0.45 ? "warning" : "destructive"} />
        <Chip icon={Activity} label="Working" value={`${runs.length} · ${p.callsPerMinute}/min`} tone="primary" />
        <Chip icon={MessagesSquare} label="Talking" value={String(world.talks)} tone="muted" />
        <Chip icon={PackageCheck} label="Delivered" value={world.streak > 2 ? `${world.deliveries} · streak ×${world.streak}` : String(world.deliveries)} tone="success" />
        {world.asks > 0 && <Chip icon={Hand} label="Asked you" value={String(world.asks)} tone="destructive" />}
        {t && <Chip icon={Coins} label="Today" value={`${formatTokens(t.tokens + t.subscription.tokens)} tokens · ${usd(t.meteredUsd + t.computeEstimateUsd)}`} tone="muted" />}
      </div>

      {/* live runs */}
      <div className="absolute bottom-3 right-3 top-14 hidden w-72 flex-col gap-2 overflow-y-auto md:flex">
        {(selectedAgent ? runs.filter((r) => r.agent === selectedAgent.name) : runs).slice(0, 8).map((r) => <RunCard key={r.taskId} run={r} now={now} onClick={() => setSelected(r.agent)} active={r.agent === selected} />)}
        {runs.length === 0 && (
          <div className="rounded-card border bg-card/90 p-3 text-xs text-muted-foreground backdrop-blur-surface">
            No agent is working right now. Runs appear here as they start.
          </div>
        )}
        {world.recent.slice(0, 4).map((r) => <RunCard key={`done-${r.taskId}`} run={r} now={now} onClick={() => setSelected(r.agent)} active={false} />)}
      </div>

      {selected && (
        <div className="absolute bottom-3 left-3 flex items-center gap-2 rounded-card border bg-card/90 px-3 py-2 text-xs backdrop-blur-surface">
          <AgentAvatar name={selected} avatar={selectedAgent?.identity?.avatar} size="sm" />
          <span className="font-medium">{selected}</span>
          <span className="text-muted-foreground">{selectedRun ? selectedRun.rows[0]?.text ?? "working" : "in the office"}</span>
          <button type="button" className="ml-1 text-muted-foreground hover:text-foreground" onClick={() => setSelected(null)}>Close</button>
        </div>
      )}
    </div>
  );
}

type Tone = "primary" | "success" | "warning" | "destructive" | "muted";
const TONE: Record<Tone, string> = {
  primary: "text-primary", success: "text-success", warning: "text-warning", destructive: "text-destructive", muted: "text-muted-foreground",
};

function Chip({ icon: Icon, label, value, tone }: { icon: typeof Gauge; label: string; value: string; tone: Tone }) {
  return (
    <div className="flex items-center gap-1.5 rounded-pill border bg-card/90 px-2.5 py-1 text-xs backdrop-blur-surface">
      <Icon className={cn("h-3.5 w-3.5", TONE[tone])} />
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums">{value}</span>
    </div>
  );
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function RunCard({ run, now, onClick, active }: { run: RunView; now: number; onClick: () => void; active: boolean }) {
  const done = run.endedAt !== undefined;
  const mix = Object.entries(run.mix).sort((a, b) => b[1] - a[1]).slice(0, 4);
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn("w-full rounded-card border bg-card/90 p-2.5 text-left text-xs backdrop-blur-surface transition-colors hover:bg-accent/60", active && "border-primary", done && "opacity-70")}
    >
      <div className="flex items-center gap-2">
        <AgentAvatar name={run.agent} size="xs" />
        <span className="font-medium">{run.agent}</span>
        <span className={cn("ml-auto tabular-nums", run.asking ? "text-destructive" : done ? (run.outcome === "ok" ? "text-success" : "text-destructive") : "text-muted-foreground")}>
          {run.asking ? "asks you" : done ? (run.outcome === "ok" ? "done" : "failed") : ago(now - run.startedAt)}
        </span>
      </div>
      {run.title && <div className="mt-1 truncate text-muted-foreground">{run.title}</div>}
      {!done && run.rows.slice(0, 3).map((row) => (
        <div key={row.id} className="mt-1 flex items-center gap-1.5">
          <span className="h-1.5 w-1.5 shrink-0 rounded-pill" style={{ background: `var(--${CAT_TOKEN[row.cat]})` }} />
          <span className="truncate">{row.text}</span>
          {row.count > 1 && <span className="text-muted-foreground">×{row.count}</span>}
        </div>
      ))}
      <div className="mt-1.5 flex flex-wrap gap-x-2 text-muted-foreground">
        {mix.map(([cat, n]) => <span key={cat}>{CATEGORY_LABEL[cat as keyof typeof CATEGORY_LABEL]} {n}</span>)}
        {run.tokens > 0 && <span>{formatTokens(run.tokens)} tokens</span>}
      </div>
    </button>
  );
}
