/**
 * What the 3D views say about a picked thing: the shared context, the lookups the detail panel
 * uses, and the one-line tooltip.
 */
import { useEffect, useState } from "react";
import { usePolpo, type AgentConfig, type ApprovalRequest, type Connector, type Mission, type ScheduleEntry, type SkillWithAssignment, type Task, type TaskRunContext, type Trigger } from "@polpo-ai/react";
import { apiUrl, config } from "@/lib/config";
import { STATUS_LABELS, kindLabel, type Computer } from "@/lib/computers-api";
import type { DataSource, DataSourceStats } from "@/hooks/use-data";
import type { WorldPick } from "./kit";
import { PLACE_TITLE, TASK_COLUMNS, columnOf, formatBytes, type PlaceKey } from "./places";
import type { Pace, RunView, StepRow, WorldSnapshot } from "./world-model";

/** A root of the Files page: the workspace, .polpo, a storage volume. */
export interface FileRoot {
  id: string; name: string; path: string; absolutePath?: string; description?: string;
  totalFiles?: number; totalSize?: number; kind?: string; volumeKind?: string; browsable?: boolean;
}

/** The Files page's roots with their weight (refreshed every few minutes: counting is not free). */
/** The file roots, and whether the first load is over (also when it failed). */
export function useFileRoots(enabled: boolean): { roots: FileRoot[]; loaded: boolean } {
  const [roots, setRoots] = useState<FileRoot[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const load = () => {
      const headers = new Headers();
      if (config.apiKey) headers.set("authorization", `Bearer ${config.apiKey}`);
      fetch(apiUrl("/api/v1/files/roots"), { headers, credentials: "include" })
        .then((r) => r.json())
        .then((j: { ok?: boolean; data?: { roots?: FileRoot[] } }) => { if (live && j.ok) setRoots(j.data?.roots ?? []); })
        .catch(() => {})
        .finally(() => { if (live) setLoaded(true); });
    };
    load();
    const t = window.setInterval(load, 5 * 60_000);
    return () => { live = false; window.clearInterval(t); };
  }, [enabled]);
  return { roots, loaded };
}

/** What a schedule runs: its mission's name. */
export const scheduleName = (ctx: Pick<WorldCtx, "missions">, s: ScheduleEntry) => ctx.missions.find((m) => m.id === s.missionId)?.name ?? s.missionId;

export interface CostColumn { label: string; value: string; sub: string }

/** Everything the panel and the tooltip read. */
export interface WorldCtx {
  mode: "office" | "map";
  snap: WorldSnapshot;
  now: number;
  pace: Pace;
  agents: AgentConfig[];
  teams: Array<{ name: string; agents: Array<{ name: string }> }>;
  computers: Computer[];
  computerOf: (r: RunView) => string | undefined;
  instanceName: string;
  instanceSub: string;
  costs: { columns: CostColumn[]; foot: string } | null;
  todayLabel: string | null;
  /** The tasks of the period on the board (and every active one). */
  tasks: Task[];
  missions: Mission[];
  data: Array<DataSource & { stats?: DataSourceStats }>;
  connectors: Connector[];
  approvals: ApprovalRequest[];
  files: FileRoot[];
  skills: SkillWithAssignment[];
  schedules: ScheduleEntry[];
  triggers: Trigger[];
  /** "last 24 hours" … */
  period: string;
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`;
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const plural = (n: number, w: string, many = `${w}s`) => `${n} ${n === 1 ? w : many}`;
export const allRuns = (ctx: WorldCtx) => [...ctx.snap.runs, ...ctx.snap.recent];
export const runsOf = (ctx: WorldCtx, agent: string) => ctx.snap.runs.filter((r) => r.agent === agent);
export const teamOf = (ctx: WorldCtx, agent: string) => ctx.teams.find((t) => t.agents.some((a) => a.name === agent))?.name;

/** "pending" → "Queued" (the board's column names). */
export function statusLabel(status: string): string {
  const c = TASK_COLUMNS.find((x) => x.key === columnOf(status));
  if (status === "cancelled") return "Cancelled";
  if (status === "paused") return "Paused";
  if (status === "awaiting_approval") return "Awaiting approval";
  return c?.title ?? status;
}

export const statusTone = (status: string): string => {
  const k = columnOf(status);
  return k === "running" ? "text-primary" : k === "review" ? "text-warning" : k === "done" ? "text-success" : k === "failed" ? "text-destructive" : "text-muted-foreground";
};

/** An execution's id on the map: the task and the run. */
export const execId = (taskId: string, runId: string) => `${taskId}#${runId}`;
export function parseExec(id: string): { taskId: string; runId: string } {
  const i = id.indexOf("#");
  return i < 0 ? { taskId: id, runId: "" } : { taskId: id.slice(0, i), runId: id.slice(i + 1) };
}

/** Every step that reached a connector ("mcp__<id>__…"), newest first. */
export function connectorRows(ctx: WorldCtx, id: string): Array<StepRow & { agent: string; taskId: string }> {
  const out: Array<StepRow & { agent: string; taskId: string }> = [];
  for (const r of allRuns(ctx)) for (const row of r.rows) if (row.tool.startsWith(`mcp__${id}__`)) out.push({ ...row, agent: r.agent, taskId: r.taskId });
  return out.sort((a, b) => b.at - a.at);
}

export function agentState(ctx: WorldCtx, name: string): string {
  const live = runsOf(ctx, name);
  if (live.some((r) => r.asking)) return "asks you a question";
  if (live.length) return live.length > 1 ? `working · ${live.length} runs` : `working on ${live[0].title || "a run"}`;
  return "in the office";
}

export const missionTasks = (ctx: WorldCtx, id: string) => ctx.tasks.filter((t) => t.missionId === id);

/** The tooltip: a title and one line. */
export function describePick(ctx: WorldCtx, p: WorldPick): { title: string; sub: string } | null {
  switch (p.kind) {
    case "agent": return { title: p.id, sub: agentState(ctx, p.id) };
    case "run": {
      const r = allRuns(ctx).find((x) => x.taskId === p.id); if (!r) return null;
      return { title: r.title || r.agent, sub: `${r.agent} · ${r.asking ? "asks you" : r.endedAt ? (r.outcome === "ok" ? "done" : "failed") : `${ago(ctx.now - r.startedAt)} · ${r.rows[0]?.text ?? "starting"}`}` };
    }
    case "computer": {
      const c = ctx.computers.find((x) => x.id === p.id); if (!c) return { title: p.id, sub: "computer" };
      const on = ctx.snap.runs.filter((r) => ctx.computerOf(r) === c.id);
      return { title: c.name, sub: `${kindLabel(c)} · ${STATUS_LABELS[c.status] ?? c.status}${on.length ? ` · ${on.map((r) => r.agent).join(", ")}` : ""}` };
    }
    case "task": {
      const t = ctx.tasks.find((x) => x.id === p.id); if (!t) return { title: "Task", sub: p.id };
      return { title: t.title, sub: `${t.assignTo} · ${statusLabel(t.status)} · ${ago(ctx.now - Date.parse(t.updatedAt))} ago` };
    }
    case "exec": {
      const { taskId } = parseExec(p.id); const t = ctx.tasks.find((x) => x.id === taskId);
      return { title: t?.title ?? "Run", sub: "where this run happened" };
    }
    case "mission": {
      const m = ctx.missions.find((x) => x.id === p.id); if (!m) return null;
      const ts = missionTasks(ctx, m.id); const done = ts.filter((t) => t.status === "done").length;
      return { title: m.name, sub: `${m.status} · ${done}/${ts.length} tasks done` };
    }
    case "data": {
      const d = ctx.data.find((x) => x.id === p.id); if (!d) return null;
      const s = d.stats;
      return { title: d.name, sub: s ? `${formatBytes(s.sizeBytes)} · ${plural(s.tables, "table")}${s.schemas > 1 ? ` · ${plural(s.schemas, "schema")}` : ""}` : `${d.kind} · measuring…` };
    }
    case "connector": {
      const c = ctx.connectors.find((x) => x.id === p.id); if (!c) return null;
      const n = connectorRows(ctx, c.id).reduce((s, r) => s + r.count, 0);
      return { title: c.name, sub: `${c.enabled ? "on" : "off"}${n ? ` · ${plural(n, "call")} in this session` : ""}` };
    }
    case "files": {
      const r = ctx.files.find((x) => x.id === p.id); if (!r) return null;
      return { title: r.name, sub: r.totalSize !== undefined ? `${plural(r.totalFiles ?? 0, "file")} · ${formatBytes(r.totalSize)}` : r.description ?? "files" };
    }
    case "schedule": {
      const sc = ctx.schedules.find((x) => x.id === p.id); if (!sc) return null;
      return { title: scheduleName(ctx, sc), sub: `${sc.expression}${sc.enabled ? "" : " · paused"}${sc.nextRunAt ? ` · next in ${ago(Date.parse(sc.nextRunAt) - ctx.now)}` : ""}` };
    }
    case "trigger": {
      const tr = ctx.triggers.find((x) => x.id === p.id); if (!tr) return null;
      return { title: tr.name, sub: `${tr.enabled ? "on" : "off"} · ${plural(tr.stats.total, "delivery", "deliveries")}${tr.stats.lastDeliveryAt ? ` · last ${ago(ctx.now - Date.parse(tr.stats.lastDeliveryAt))} ago` : ""}` };
    }
    case "place": {
      const k = p.id as PlaceKey;
      const sub = k === "tasks" ? `${ctx.tasks.length} · ${ctx.period}` : k === "missions" ? plural(ctx.missions.length, "mission")
        : k === "data" ? plural(ctx.data.length, "source") : k === "connectors" ? plural(ctx.connectors.length, "connector")
        : k === "files" ? plural(ctx.files.length, "root") : k === "skills" ? plural(ctx.skills.length, "skill")
        : k === "automations" ? `${plural(ctx.schedules.length, "schedule")} · ${plural(ctx.triggers.length, "trigger")}`
        : ctx.approvals.length ? `${ctx.approvals.length} waiting for you` : "nothing waiting";
      return { title: PLACE_TITLE[k] ?? p.id, sub };
    }
    case "instance": return { title: ctx.instanceName, sub: `${plural(ctx.agents.length, "agent")} · ${plural(ctx.computers.length, "computer")}` };
    case "board": return { title: "Costs and tokens", sub: ctx.todayLabel ?? "today" };
    case "tray": return { title: "Deliveries", sub: `${ctx.snap.deliveries} delivered${ctx.snap.streak > 2 ? ` · streak ×${ctx.snap.streak}` : ""}` };
    case "team": {
      const t = ctx.teams.find((x) => x.name === p.id); if (!t) return null;
      const busy = t.agents.filter((a) => runsOf(ctx, a.name).length > 0).length;
      return { title: t.name, sub: `${plural(t.agents.length, "agent")} · ${busy} working` };
    }
  }
}

/**
 * A task with every run (lists carry a slim record): fetched when asked and again when the task
 * changes (`version`: its updatedAt in the lists).
 */
export function useFullTask(taskId: string | undefined, version?: string): { task: Task | undefined; loading: boolean } {
  const { client } = usePolpo();
  const [state, setState] = useState<{ id?: string; task?: Task; done: boolean }>({ done: false });
  useEffect(() => {
    if (!taskId) return;
    let live = true;
    client.getTask(taskId)
      .then((task) => { if (live) setState({ id: taskId, task, done: true }); })
      .catch(() => { if (live) setState({ id: taskId, done: true }); });
    return () => { live = false; };
  }, [client, taskId, version]);
  return state.id === taskId ? { task: state.task, loading: !state.done } : { task: undefined, loading: !!taskId };
}

/** The runs of a task, newest first. */
export const runsNewestFirst = (t: Task | undefined): TaskRunContext[] => [...(t?.runs ?? [])].reverse();
