/**
 * What the 3D views say about a picked thing: the shared context, the lookups the detail panel
 * uses, and the one-line tooltip.
 */
import type { AgentConfig } from "@polpo-ai/react";
import { STATUS_LABELS, kindLabel, type Computer } from "@/lib/computers-api";
import type { WorldPick } from "./kit";
import { STATIONS, stationFor, type StationKey } from "./map-scene";
import type { Pace, RunView, StepRow, WorldSnapshot } from "./world-model";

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
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
export const station = (k: string) => STATIONS.find((s) => s.key === k);
export const allRuns = (ctx: WorldCtx) => [...ctx.snap.runs, ...ctx.snap.recent];
export const runsOf = (ctx: WorldCtx, agent: string) => ctx.snap.runs.filter((r) => r.agent === agent);
export const teamOf = (ctx: WorldCtx, agent: string) => ctx.teams.find((t) => t.agents.some((a) => a.name === agent))?.name;

/** Every step that reached a connector, newest first. */
export function stationRows(ctx: WorldCtx, key: StationKey): Array<StepRow & { agent: string; taskId: string }> {
  const out: Array<StepRow & { agent: string; taskId: string }> = [];
  for (const r of allRuns(ctx)) for (const row of r.rows) if (stationFor(row.cat, row.tool) === key) out.push({ ...row, agent: r.agent, taskId: r.taskId });
  return out.sort((a, b) => b.at - a.at);
}

export function agentState(ctx: WorldCtx, name: string): string {
  const live = runsOf(ctx, name);
  if (live.some((r) => r.asking)) return "asks you a question";
  if (live.length) return live.length > 1 ? `working · ${live.length} runs` : `working on ${live[0].title || "a run"}`;
  return "in the office";
}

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
    case "station": {
      const s = station(p.id); if (!s) return null;
      if (p.id === "llm") return { title: s.title, sub: `${plural(ctx.snap.runs.length, "agent")} thinking now` };
      const n = stationRows(ctx, p.id as StationKey).reduce((sum, r) => sum + r.count, 0);
      return { title: s.title, sub: n ? `${plural(n, "call")} in this session` : s.sub };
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

