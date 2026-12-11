/**
 * The Agents page's 3D views — "Office" (every agent at its desk, by team) and "Activity map" (the
 * whole instance as one world, built from what it has: computers, the task board of the chosen
 * period, missions, data sources, connectors, approvals, deliveries, costs) — driven by the live
 * events and navigable: search, click to zoom and read, pick a task or one of its executions to see
 * the agent back on the computer it used. Loaded lazily (three.js stays out of the main bundle). The scenes take their colours from
 * the theme tokens and are redrawn when the look changes.
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApprovals, useConnectors, useEvents, useCostSummary, useMissions, useSchedules, useSkills, useTasks, useTriggers, type AgentConfig, type Task, type TaskStatus } from "@polpo-ai/react";
import { Activity, ArrowLeft, Loader2, Gauge, MessagesSquare, PackageCheck, Sparkles, Hand, Coins, Maximize2, Minimize2, MousePointerClick } from "lucide-react";
import { useAgentsPage } from "@/components/agents/agents-page-context";
import { useComputers } from "@/hooks/use-computers";
import { useDataSources, useDataSourceStats } from "@/hooks/use-data";
import { useInstanceBranding, productName, productTagline } from "@/lib/branding";
import { brandLogoCandidates } from "@/lib/brand-logo";
import { useResolvedAppearance } from "@/lib/appearance";
import { agentColor } from "@/lib/agent-colors";
import { config } from "@/lib/config";
import { cn } from "@/lib/utils";
import { readSceneTheme, watchTheme, agentToken, type SceneTheme } from "./scene-theme";
import {
  PACE_LABEL, applyEvents, computerOfRun, emptyWorld, formatTokens, pace, seedFromProcesses, snapshot, syncTokens,
  type RunView, type WorldSnapshot, type WorldState,
} from "./world-model";
import { MapScene, type Board, type MapAgent, type MapComputer, type Replay, type SceneEvents } from "./map-scene";
import { PLACE_MAX, type PlacesInput } from "./places";
import { WorldSearch } from "./world-search";
import { ScaleTour, WorldScale } from "./world-scale";
import { readScale, tourSteps, writeScale, type ScaleState } from "./company-scale";
import { OfficeScene, type DeskStatus, type OfficeTeam } from "./office-scene";
import { pickKey, type WorldPick } from "./kit";
import { DetailPanel, RunCard } from "./world-details";

const LivePanel = lazy(() => import("@/components/computers/computer-live-panel").then((m) => ({ default: m.ComputerLivePanel })));
import { ago, describePick, execId, parseExec, scheduleName, useFileRoots, useFullTask, type WorldCtx } from "./world-describe";

export type WorldMode = "office" | "map";

/** The events the views listen to. */
const WORLD_EVENTS = ["agent:spawned", "agent:activity", "agent:finished", "agent:message", "task:question", "task:outcome", "computer:changed"];

function avatarUrl(path: string | undefined): string | undefined {
  return path ? `${config.baseUrl || ""}/api/v1/files/read?path=${encodeURIComponent(path)}` : undefined;
}

/** The periods the task board can show. */
const RANGES = [
  { key: "24h", label: "24h", period: "last 24 hours" },
  { key: "7d", label: "7d", period: "last 7 days" },
  { key: "30d", label: "30d", period: "last 30 days" },
] as const;
type RangeKey = (typeof RANGES)[number]["key"];
const RANGE_KEY = "polpo.agents.world.range";
const ACTIVE: TaskStatus[] = ["pending", "assigned", "in_progress", "review", "awaiting_approval", "paused"];
const MISSION_LIVE = new Set(["active", "paused", "scheduled", "recurring"]);
/** The canvas shows once everything has loaded and the world has been still this long (ms), or this long after mounting at the latest. */
const REVEAL_QUIET = 250, REVEAL_MAX = 6000;

function readRange(): RangeKey {
  try { const v = localStorage.getItem(RANGE_KEY); return RANGES.some((r) => r.key === v) ? (v as RangeKey) : "24h"; } catch { return "24h"; }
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
  const { computers, loading: computersLoading, upsert, drop, refresh } = useComputers({ live: false });
  const computerStore = useMemo(() => ({ upsert, drop, refresh }), [upsert, drop, refresh]);
  const { summary } = useCostSummary({ range: "today" });
  const branding = useInstanceBranding();
  const { dark } = useResolvedAppearance();
  const logoUrl = brandLogoCandidates(branding, dark)[0];
  const name = productName(branding);
  const tagline = productTagline(branding);

  // the instance's own things (the map only)
  const onMap = mode === "map";
  const [range, setRangeState] = useState<RangeKey>(readRange);
  const setRange = useCallback((r: RangeKey) => { setRangeState(r); try { localStorage.setItem(RANGE_KEY, r); } catch { /* private mode */ } }, []);
  const period = RANGES.find((r) => r.key === range)!.period;
  const activeTasks = useTasks({ status: ACTIVE }, { limit: 200, enabled: onMap });
  const periodTasks = useTasks(undefined, { updatedSince: range, limit: 400, enabled: onMap });
  const tasks = useMemo<Task[]>(() => {
    const by = new Map<string, Task>();
    for (const t of [...periodTasks.tasks, ...activeTasks.tasks]) by.set(t.id, t);
    return [...by.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }, [activeTasks.tasks, periodTasks.tasks]);
  const { missions: allMissions, isLoading: missionsLoading } = useMissions();
  const missions = useMemo(() => {
    const withTasks = new Set(tasks.map((t) => t.missionId).filter(Boolean));
    return allMissions.filter((m) => MISSION_LIVE.has(m.status) || withTasks.has(m.id))
      .sort((a, b) => Number(b.status === "active") - Number(a.status === "active") || Date.parse(b.updatedAt ?? "") - Date.parse(a.updatedAt ?? ""));
  }, [allMissions, tasks]);
  const { sources, loading: dataLoading } = useDataSources();
  const stats = useDataSourceStats(onMap ? sources.map((s) => s.id) : []);
  const data = useMemo(() => sources.map((s) => ({ ...s, stats: stats[s.id] })), [sources, stats]);
  const { connectors, isLoading: connectorsLoading } = useConnectors();
  const [scaleOpt, setScaleOptState] = useState<ScaleState>(readScale);
  const setScaleOpt = useCallback((s: ScaleState) => { setScaleOptState(s); writeScale(s); }, []);
  const { pending: approvals } = useApprovals("pending");
  const { roots: fileRoots, loaded: filesLoaded } = useFileRoots(onMap);
  const { skills, isLoading: skillsLoading } = useSkills();
  const { schedules, isLoading: schedulesLoading } = useSchedules();
  const { triggers, isLoading: triggersLoading } = useTriggers();

  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sceneRef = useRef<MapScene | OfficeScene | null>(null);
  const worldRef = useRef<WorldState>(emptyWorld());
  const [snap, setSnap] = useState<WorldSnapshot>(() => snapshot(emptyWorld()));
  const [picked, setPicked] = useState<WorldPick | null>(null);
  const [tour, setTour] = useState<number | null>(null);
  const pickedRef = useRef<WorldPick | null>(null);
  useEffect(() => { pickedRef.current = picked; }, [picked]);
  // the second zoom level on a computer: right at its screen, with its live desktop in place
  const [screenId, setScreenId] = useState<string | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<WorldPick | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const hoverKey = useRef("");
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
  const places = useMemo<PlacesInput>(() => ({
    tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, agent: t.assignTo, missionId: t.missionId, at: Date.parse(t.updatedAt) })),
    missions: missions.slice(0, PLACE_MAX.missions).map((m) => ({ id: m.id, name: m.name, status: m.status, tasks: tasks.filter((t) => t.missionId === m.id).map((t) => ({ status: t.status })) })),
    data: data.map((d) => ({ id: d.id, name: d.name, kind: d.kind, sizeBytes: d.stats?.sizeBytes, tables: d.stats?.tables })),
    connectors: connectors.map((c) => ({ id: c.id, name: c.name, enabled: c.enabled })),
    approvals: approvals.length,
    files: fileRoots.map((r) => ({ id: r.id, name: r.name, files: r.totalFiles, size: r.totalSize, volume: r.kind === "volume" })),
    skills: skills.map((k) => ({ name: k.name, agents: k.assignedTo.length })),
    automations: [
      ...schedules.map((sc) => ({ kind: "schedule" as const, id: sc.id, name: scheduleName({ missions: allMissions }, sc), enabled: sc.enabled, failed: sc.lastOutcome === "failed" })),
      ...triggers.map((t) => ({ kind: "trigger" as const, id: t.id, name: t.name, enabled: t.enabled, failed: t.stats.lastStatus === "rejected" })),
    ].sort((a, b) => Number(b.enabled) - Number(a.enabled)),
    period,
  }), [tasks, missions, data, connectors, approvals.length, fileRoots, skills, schedules, triggers, allMissions, period]);
  const defaultComputer = useMemo(() => new Map(agents.map((a) => [a.name, (a as AgentConfig & { defaultComputer?: string }).defaultComputer])), [agents]);

  // the map's size depends on what the instance has (computers, missions, data, files, skills, automations):
  // the canvas shows once all of it has loaded and nothing changed for a moment (REVEAL_MAX at the latest)
  const worldReady = mode !== "map" || (!computersLoading && !missionsLoading && !dataLoading && !connectorsLoading && filesLoaded
    && !skillsLoading && !schedulesLoading && !triggersLoading);
  const readyRef = useRef(false);
  const veilRef = useRef<HTMLDivElement>(null);
  const reveal = useRef({ t0: 0, timer: 0, done: true });
  const nudgeReveal = useCallback(() => {
    const r = reveal.current; if (r.done) return;
    window.clearTimeout(r.timer);
    const left = REVEAL_MAX - (performance.now() - r.t0);
    const wait = Math.max(0, readyRef.current ? Math.min(REVEAL_QUIET, left) : left);
    r.timer = window.setTimeout(() => {
      r.done = true;
      const s = sceneRef.current, cv = canvasRef.current, veil = veilRef.current;
      if (s instanceof MapScene) s.settleCamera();
      if (cv) { cv.style.transition = "opacity 0.3s ease-out"; cv.style.opacity = "1"; }
      if (veil) veil.style.opacity = "0";
    }, wait);
  }, []);
  useEffect(() => { readyRef.current = worldReady; nudgeReveal(); }, [worldReady, nudgeReveal]);

  // mount the scene (again when the mode or the look changes)
  useEffect(() => {
    const host = hostRef.current, cv = canvasRef.current;
    if (!host || !cv || !theme) return;
    const sub = `Polpo instance · ${agents.length} agent${agents.length === 1 ? "" : "s"}`;
    const events: SceneEvents = {
      onPick: (p) => {
        setTour(null);
        // a second click on the computer zoomed in on: to its screen
        if (p?.kind === "computer" && pickKey(p) === pickKey(pickedRef.current)) { setScreenId(p.id); return; }
        setPicked((cur) => (p && pickKey(p) !== pickKey(cur) ? p : null));
      },
      onScreenRect: (r) => {
        const el = overlayRef.current; if (!el) return;
        if (!r) { el.style.visibility = "hidden"; return; }
        Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px`, visibility: "visible" });
      },
      onScreenLeave: () => setScreenId(null),
      onHover: (p, x, y) => {
        const tip = tipRef.current;
        if (tip) { tip.style.transform = `translate(${Math.round(x + 14)}px, ${Math.round(y + 16)}px)`; }
        const k = pickKey(p);
        if (k !== hoverKey.current) { hoverKey.current = k; setHover(p); }
      },
    };
    const scene = mode === "map"
      ? new MapScene(cv, host, { theme, agents: mapAgents, computers: mapComputers, instanceName: name, instanceSub: sub, logoUrl, places }, events)
      : new OfficeScene(cv, host, { theme, teams: officeTeams, instanceName: name, instanceSub: tagline, logoUrl }, events);
    sceneRef.current = scene;
    worldRef.current.cues = [];
    // hidden until the world settles (places, computers and agents arrive a beat after the first frame
    // and can grow the map): then shown at once, already framed, instead of a jump in front of the user
    cv.style.transition = "none"; cv.style.opacity = "0";
    if (veilRef.current) veilRef.current.style.opacity = "1";
    reveal.current = { t0: performance.now(), timer: 0, done: false };
    nudgeReveal();
    return () => { window.clearTimeout(reveal.current.timer); scene.dispose(); sceneRef.current = null; };
    // the scene is fed below; it is rebuilt only for the mode and the look
  }, [mode, theme]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { const s = sceneRef.current; if (s instanceof MapScene) s.setAgents(mapAgents); nudgeReveal(); }, [mapAgents, nudgeReveal]);
  useEffect(() => { const s = sceneRef.current; if (s instanceof MapScene) s.setComputers(mapComputers); nudgeReveal(); }, [mapComputers, nudgeReveal]);
  useEffect(() => { const s = sceneRef.current; if (s instanceof OfficeScene) s.setTeams(officeTeams); }, [officeTeams]);
  useEffect(() => { const s = sceneRef.current; if (s instanceof MapScene) s.setPlaces(places); nudgeReveal(); }, [places, nudgeReveal]);
  // real companies' circles: one agent = one person
  const scaleMine = Math.max(1, agents.length);
  useEffect(() => {
    const s = sceneRef.current;
    if (s instanceof MapScene) s.setScale(scaleOpt.on ? { mine: scaleMine, extra: scaleOpt.extra } : null);
  }, [scaleOpt.on, scaleOpt.extra, scaleMine, mode, theme]);
  const showScale = useCallback((n: number) => {
    setPicked(null);
    // after the circles exist (the switch may have just turned them on)
    requestAnimationFrame(() => { const s = sceneRef.current; if (s instanceof MapScene) s.showScale(n); });
  }, []);
  // the tour of the scale: one circle every few seconds, from you to the biggest
  const startTour = useCallback(() => { setPicked(null); setScaleOpt({ ...scaleOpt, on: true }); setTour(0); }, [scaleOpt, setScaleOpt]);
  const flyToScale = useCallback((n: number) => {
    requestAnimationFrame(() => { const s = sceneRef.current; if (s instanceof MapScene) s.showScale(n); });
  }, []);
  const tourAt = tour !== null && scaleOpt.on && mode === "map" ? tour : null;
  // picking something on the map lets go of the lit company circle
  useEffect(() => { const s = sceneRef.current; if (picked && s instanceof MapScene) s.highlightScale(null); }, [picked]);
  useEffect(() => {
    if (tourAt === null) return;
    const steps = tourSteps(scaleMine);
    const step = steps[tourAt]; if (!step) return;
    flyToScale(step.people);
    if (tourAt >= steps.length - 1) return;
    const t = window.setTimeout(() => setTour((i) => (i === null ? null : i + 1)), tourAt === 0 ? 2200 : 2800);
    return () => window.clearTimeout(t);
  }, [tourAt, scaleMine, flyToScale]);
  // what is selected in this view: the office has no computers, connectors, board or tray; a run there is its agent's desk
  const selected = useMemo<WorldPick | null>(() => {
    if (!picked) return null;
    if (mode === "office" && !["agent", "run", "team", "instance"].includes(picked.kind)) return null;
    if (mode === "map" && picked.kind === "team") return null;
    return picked;
  }, [picked, mode]);
  const screenOn = mode === "map" && screenId && selected?.kind === "computer" && selected.id === screenId ? screenId : null;
  useEffect(() => { const s = sceneRef.current; if (s instanceof MapScene) s.setScreen(screenOn); }, [screenOn, mode, theme]);
  // the live desktop on the 3D monitor: the one at the screen if open, else the panel's
  const feeds = useRef(new Map<"panel" | "screen", { id: string; canvas: HTMLCanvasElement }>());
  const feed = useCallback((owner: "panel" | "screen", id: string, canvas: HTMLCanvasElement | null) => {
    if (canvas) feeds.current.set(owner, { id, canvas }); else feeds.current.delete(owner);
    const f = feeds.current.get("screen") ?? feeds.current.get("panel");
    const s = sceneRef.current; if (s instanceof MapScene) s.setScreenFeed(f?.id ?? null, f?.canvas ?? null);
  }, []);
  const panelFeed = useCallback((id: string, canvas: HTMLCanvasElement | null) => feed("panel", id, canvas), [feed]);
  const runAgent = selected?.kind === "run" ? [...snap.runs, ...snap.recent].find((r) => r.taskId === selected.id)?.agent : undefined;

  // where a task or one of its executions happened: a ghost of its agent on that computer
  const replayTaskId = selected?.kind === "task" ? selected.id : selected?.kind === "exec" ? parseExec(selected.id).taskId : undefined;
  const { task: replayTask } = useFullTask(onMap ? replayTaskId : undefined, tasks.find((t) => t.id === replayTaskId)?.updatedAt);
  const liveRun = replayTaskId ? snap.runs.find((r) => r.taskId === replayTaskId) : undefined;
  const replay = useMemo<Replay | null>(() => {
    if (!onMap || !replayTask || !selected) return null;
    const runs = replayTask.runs ?? [];
    const run = selected.kind === "exec" ? runs.find((r) => r.runId === parseExec(selected.id).runId) : runs.at(-1);
    if (!run || (selected.kind === "task" && liveRun)) return null; // running now: the live figure is the one to look at
    const start = Date.parse(run.startedAt);
    return {
      key: execId(replayTask.id, run.runId), agent: run.agent ?? replayTask.assignTo, computerId: run.computer.id,
      label: replayTask.title, when: `${ago(now - start)} ago`, taskId: replayTask.id,
    };
  }, [onMap, replayTask, selected, liveRun, now]);
  useEffect(() => { const s = sceneRef.current; if (s instanceof MapScene) s.setReplay(replay); }, [replay, mode, theme]);

  const onBoard = selected?.kind === "task" && tasks.some((t) => t.id === selected.id);
  const sceneFocus = useMemo<WorldPick | null>(() => {
    if (mode === "office" && selected?.kind === "run") return runAgent ? { kind: "agent", id: runAgent } : null;
    // a task off the board (found by the search): look at where it ran
    if (selected?.kind === "task" && !onBoard) return liveRun ? { kind: "run", id: liveRun.taskId } : replay ? { kind: "exec", id: replay.key } : null;
    return selected;
  }, [mode, selected, runAgent, onBoard, liveRun, replay]);
  const focusKey = pickKey(sceneFocus);
  useEffect(() => { sceneRef.current?.focus(sceneFocus); }, [focusKey, mode, theme, replay?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!picked) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { if (screenOn) setScreenId(null); else setPicked(null); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picked, screenOn]);
  const select = useCallback((p: WorldPick) => { setTour(null); setPicked(p); }, []);

  // full screen: the button, or F
  const toggleFullscreen = useCallback(() => {
    const el = rootRef.current; if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void el.requestFullscreen?.().catch(() => {});
  }, []);
  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === rootRef.current);
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key.toLowerCase() !== "f" || e.metaKey || e.ctrlKey || e.altKey || (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))) return;
      e.preventDefault(); toggleFullscreen();
    };
    document.addEventListener("fullscreenchange", onChange); window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("fullscreenchange", onChange); window.removeEventListener("keydown", onKey); };
  }, [toggleFullscreen]);

  // keep what is zoomed in on in the middle of the free part of the view, beside (or above) the panel
  const panelRef = useRef<HTMLElement>(null);
  const hasPanel = !!selected && !screenOn;
  useEffect(() => {
    const scene = sceneRef.current, host = hostRef.current, panel = panelRef.current;
    if (!scene || !host) return;
    if (!hasPanel || !panel) { scene.setInset(0, 0); return; }
    const measure = () => {
      const h = host.getBoundingClientRect(), r = panel.getBoundingClientRect();
      if (r.left > h.left + h.width * 0.3) scene.setInset(h.right - r.left + 12, 0);
      else scene.setInset(0, h.bottom - r.top + 12);
    };
    measure();
    const ro = new ResizeObserver(measure); ro.observe(panel); ro.observe(host);
    return () => ro.disconnect();
  }, [hasPanel, mode, theme, focusKey]);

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
  const board = useMemo<Board | null>(() => {
    if (!summary) return null;
    const t = summary.totals;
    return {
      title: "Costs and tokens", subtitle: "today · live from the Costs page",
      columns: [
        { label: "Tokens", value: formatTokens(t.tokens + t.subscription.tokens), sub: "read and written by the models", token: "foreground" },
        { label: "Subscriptions", value: `≈ ${usd(t.subscription.listUsd, 0)}`, sub: "list price, not billed", token: "chart-4" },
        { label: "Computers", value: usd(t.computeEstimateUsd), sub: "estimate, uptime × rate", token: "success" },
        { label: "Metered", value: usd(t.meteredUsd), sub: "pay-as-you-go spend", token: "warning" },
      ],
      foot: summary.budget ? `monthly budget: ${usd(summary.budget.spentUsd)} of ${usd(summary.budget.budgetUsd)}` : "subscriptions are not billed spend; computers are an estimate",
    };
  }, [summary]);
  useEffect(() => {
    const s = sceneRef.current;
    if (s instanceof MapScene && board) s.setBoard(board);
  }, [board, mode, theme]);

  const t = summary?.totals;
  const todayLabel = t ? `${formatTokens(t.tokens + t.subscription.tokens)} tokens · ${usd(t.meteredUsd + t.computeEstimateUsd)}` : null;
  const ctx: WorldCtx = {
    mode, snap, now, pace: p, agents, teams: officeTeams, computers: computers.filter((c) => c.status !== "deleted" && c.status !== "archived"),
    computerOf: (r: RunView) => computerOfRun(r, computers, defaultComputer.get(r.agent)),
    instanceName: name, instanceSub: mode === "map" ? `Polpo instance · ${tagline}` : tagline,
    costs: board ? { columns: board.columns.map(({ label, value, sub }) => ({ label, value, sub })), foot: board.foot } : null,
    todayLabel, tasks, missions: allMissions.filter((m) => missions.includes(m) || schedules.some((sc) => sc.missionId === m.id)), data, connectors, approvals, period,
    files: fileRoots, skills, schedules, triggers,
  };
  const tip = hover && pickKey(hover) !== pickKey(selected) ? describePick(ctx, hover) : null;

  return (
    <div ref={rootRef} className={cn("relative flex min-h-[28rem] flex-1 overflow-hidden bg-card", fullscreen ? "rounded-none" : "rounded-card border")}>
      <div ref={hostRef} className="absolute inset-0">
        <canvas ref={canvasRef} className="block h-full w-full" aria-label={mode === "map" ? "Activity map" : "Office"} />
        <div ref={veilRef} aria-hidden className="pointer-events-none absolute inset-0 flex items-center justify-center text-muted-foreground transition-opacity duration-300">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      </div>

      {/* pace */}
      <button
        type="button"
        onClick={toggleFullscreen}
        aria-label={fullscreen ? "Exit full screen" : "Full screen"}
        title={fullscreen ? "Exit full screen (F)" : "Full screen (F)"}
        className="absolute right-3 top-3 z-20 flex h-7 w-7 items-center justify-center rounded-pill border bg-card/90 text-muted-foreground backdrop-blur-surface transition-colors hover:bg-accent hover:text-foreground"
      >
        {fullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
      </button>

      {onMap && (
        <div className="absolute right-12 top-3 z-20 flex items-center gap-2">
          <WorldSearch ctx={ctx} onSelect={select} />
          <WorldScale value={scaleOpt} onChange={setScaleOpt} mine={scaleMine} onShow={showScale} onTour={startTour} />
          <div role="radiogroup" aria-label="Tasks of the" className="flex h-7 items-center rounded-pill border bg-card/90 p-0.5 text-xs backdrop-blur-surface">
            {RANGES.map((r) => (
              <button key={r.key} type="button" role="radio" aria-checked={range === r.key} title={`Tasks of the ${r.period}`} onClick={() => setRange(r.key)}
                className={cn("h-6 rounded-pill px-2 tabular-nums transition-colors", range === r.key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
                {r.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className={cn("pointer-events-none absolute left-3 flex flex-wrap gap-2", onMap ? "top-12 max-w-[calc(100%-1.5rem)] md:max-w-[calc(100%-20rem)] lg:top-3 lg:max-w-[calc(100%-32rem)]" : "top-3 max-w-[calc(100%-4rem)]")}>
        <Chip icon={Gauge} label="Pace" value={`${PACE_LABEL[p.level]} · ${Math.round(p.energy * 100)}%`} tone={p.level === "turbo" ? "warning" : p.level === "calm" ? "muted" : "primary"} />
        <Chip icon={Sparkles} label="Efficacy" value={`${Math.round(p.efficacy * 100)}%`} tone={p.efficacy > 0.75 ? "success" : p.efficacy > 0.45 ? "warning" : "destructive"} />
        <Chip icon={Activity} label="Working" value={`${runs.length} · ${p.callsPerMinute}/min`} tone="primary" />
        <Chip icon={MessagesSquare} label="Talking" value={String(world.talks)} tone="muted" />
        <Chip icon={PackageCheck} label="Delivered" value={world.streak > 2 ? `${world.deliveries} · streak ×${world.streak}` : String(world.deliveries)} tone="success" />
        {world.asks > 0 && <Chip icon={Hand} label="Asked you" value={String(world.asks)} tone="destructive" />}
        {todayLabel && <Chip icon={Coins} label="Today" value={todayLabel} tone="muted" />}
      </div>

      {/* the pointer's tooltip (moved by the scene without re-rendering) */}
      <div ref={tipRef} className={cn("pointer-events-none absolute left-0 top-0 z-20 max-w-64 rounded-lg border bg-popover/95 px-2.5 py-1.5 text-xs shadow-raised backdrop-blur-surface transition-opacity duration-150", tip ? "opacity-100" : "opacity-0")}>
        {tip && (<><div className="truncate font-medium">{tip.title}</div><div className="truncate text-muted-foreground">{tip.sub}</div></>)}
      </div>

      {tourAt !== null && <ScaleTour step={tourAt} mine={scaleMine} onStep={setTour} onClose={() => setTour(null)} />}
      {screenOn && (
        <>
          <div ref={overlayRef} className="absolute z-20" style={{ visibility: "hidden" }} data-testid="world-screen">
            <Suspense fallback={null}>
              <LivePanel computerId={screenOn} variant="screen" onScreen={(cv) => feed("screen", screenOn, cv)} />
            </Suspense>
          </div>
          <button type="button" onClick={() => setScreenId(null)} className="absolute bottom-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-pill border bg-card/95 px-3 py-1.5 text-xs shadow-raised backdrop-blur-surface hover:bg-accent">
            <ArrowLeft className="h-3.5 w-3.5" />Back to the computer <span className="text-muted-foreground">· Esc, or scroll out</span>
          </button>
        </>
      )}
      {selected && !screenOn ? (
        <DetailPanel ctx={ctx} pick={selected} onSelect={select} onClose={() => setPicked(null)} computerStore={computerStore} panelRef={panelRef}
          onLiveScreen={onMap ? panelFeed : undefined} onGoToScreen={onMap ? setScreenId : undefined} />
      ) : screenOn ? null : (
        <div className="absolute bottom-3 right-3 top-14 hidden w-72 flex-col gap-2 overflow-y-auto md:flex">
          {runs.slice(0, 8).map((r) => <RunCard key={r.taskId} run={r} now={now} onClick={() => setPicked({ kind: "run", id: r.taskId })} />)}
          {runs.length === 0 && (
            <div className="rounded-card border bg-card/90 p-3 text-xs text-muted-foreground backdrop-blur-surface">
              No agent is working right now. Runs appear here as they start.
            </div>
          )}
          {world.recent.slice(0, 4).map((r) => <RunCard key={`done-${r.taskId}`} run={r} now={now} onClick={() => setPicked({ kind: "run", id: r.taskId })} />)}
        </div>
      )}

      {!selected && (
        <div className="pointer-events-none absolute bottom-3 left-3 hidden items-center gap-1.5 rounded-pill border bg-card/80 px-2.5 py-1 text-xs text-muted-foreground backdrop-blur-surface sm:flex">
          <MousePointerClick className="h-3.5 w-3.5" />
          {mode === "map" ? "Click a task, an agent, a computer or a place to zoom in" : "Click a desk or a team to zoom in"} · drag to turn · scroll to zoom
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
