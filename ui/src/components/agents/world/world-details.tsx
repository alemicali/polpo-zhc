/**
 * What the 3D views show about the thing you clicked: a side panel with its context — an agent's
 * runs, a run's steps, a computer with the same controls as its page (start, stop, watch and take
 * control), a task and its executions (each one puts its agent back on the computer it used), a
 * mission's tasks, a data source's weight (size, schemas, tables, rows), a connector's calls, the
 * approvals waiting, the instance, today's costs, the deliveries, a team.
 */
import { Suspense, lazy, useEffect, type ReactNode, type Ref } from "react";
import { Link } from "react-router-dom";
import { AlarmClock, ArrowUpRight, BookOpen, Boxes, Coins, Cpu, Database, Flag, FolderOpen, History, ListChecks, Loader2, Monitor, PackageCheck, Plug, RefreshCw, Stamp, Users, Webhook, X, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { ACTION_META, PRIMARY_ACTIONS, actionLabel } from "@/components/computers/computer-actions";
import { ComputerConfirmDialog } from "@/components/computers/computer-confirm-dialog";
import { StatusBadge } from "@/components/computers/status-badge";
import { useComputerActions } from "@/hooks/use-computer-actions";
import type { UseComputersReturn } from "@/hooks/use-computers";
import { availableActions, kindLabel } from "@/lib/computers-api";
import { cn } from "@/lib/utils";
import type { WorldPick } from "./kit";
import { CAT_TOKEN } from "./map-scene";
import { PLACE_MAX, TASK_COLUMNS, columnOf, formatBytes, type PlaceKey } from "./places";
import { CATEGORY_LABEL, PACE_LABEL, formatTokens, type RunView, type StepRow } from "./world-model";
import {
  agentState, ago, allRuns, connectorRows, duration, execId, missionTasks, parseExec, plural, runsNewestFirst, runsOf, scheduleName, statusLabel, statusTone, teamOf,
  useFullTask, type WorldCtx,
} from "./world-describe";

const LazyLivePanel = lazy(() => import("@/components/computers/computer-live-panel").then((m) => ({ default: m.ComputerLivePanel })));

// ── panel ──

export function DetailPanel({ ctx, pick, onSelect, onClose, computerStore, panelRef, onLiveScreen, onGoToScreen }: {
  ctx: WorldCtx;
  pick: WorldPick;
  onSelect: (p: WorldPick) => void;
  onClose: () => void;
  computerStore: Pick<UseComputersReturn, "upsert" | "drop" | "refresh">;
  panelRef?: Ref<HTMLElement>;
  /** The live desktop's canvas of a computer (null: gone), to draw it on the 3D monitor too. */
  onLiveScreen?: (computerId: string, canvas: HTMLCanvasElement | null) => void;
  /** Zoom in to the computer's screen. */
  onGoToScreen?: (computerId: string) => void;
}) {
  const wide = pick.kind === "computer" || pick.kind === "data";
  return (
    <aside
      ref={panelRef}
      key={`${pick.kind}:${pick.id}`}
      className={cn(
        "absolute inset-x-2 bottom-2 z-10 flex max-h-[62%] flex-col overflow-hidden rounded-card border bg-card/95 shadow-raised backdrop-blur-surface",
        "animate-in fade-in slide-in-from-bottom-4 duration-200 md:inset-x-auto md:bottom-auto md:right-3 md:top-14 md:max-h-[calc(100%-4.5rem)] md:slide-in-from-right-4",
        wide ? "md:w-[30rem]" : "md:w-80",
      )}
      data-testid="world-detail"
    >
      <button type="button" onClick={onClose} aria-label="Close" className="absolute right-2 top-2 z-10 rounded-pill p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
        <X className="h-4 w-4" />
      </button>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs">
        {pick.kind === "agent" && <AgentDetail ctx={ctx} name={pick.id} onSelect={onSelect} />}
        {pick.kind === "run" && <RunDetail ctx={ctx} id={pick.id} onSelect={onSelect} />}
        {pick.kind === "computer" && <ComputerDetail ctx={ctx} id={pick.id} onSelect={onSelect} store={computerStore} onLiveScreen={onLiveScreen} onGoToScreen={onGoToScreen} />}
        {pick.kind === "task" && <TaskDetail ctx={ctx} id={pick.id} onSelect={onSelect} />}
        {pick.kind === "exec" && <ExecDetail ctx={ctx} id={pick.id} onSelect={onSelect} />}
        {pick.kind === "mission" && <MissionDetail ctx={ctx} id={pick.id} onSelect={onSelect} />}
        {pick.kind === "data" && <DataDetail ctx={ctx} id={pick.id} />}
        {pick.kind === "connector" && <ConnectorDetail ctx={ctx} id={pick.id} onSelect={onSelect} />}
        {pick.kind === "files" && <FilesDetail ctx={ctx} id={pick.id} />}
        {pick.kind === "schedule" && <ScheduleDetail ctx={ctx} id={pick.id} onSelect={onSelect} />}
        {pick.kind === "trigger" && <TriggerDetail ctx={ctx} id={pick.id} />}
        {pick.kind === "place" && <PlaceDetail ctx={ctx} k={pick.id as PlaceKey} onSelect={onSelect} />}
        {pick.kind === "instance" && <InstanceDetail ctx={ctx} />}
        {pick.kind === "board" && <BoardDetail ctx={ctx} />}
        {pick.kind === "tray" && <TrayDetail ctx={ctx} onSelect={onSelect} />}
        {pick.kind === "team" && <TeamDetail ctx={ctx} name={pick.id} onSelect={onSelect} />}
      </div>
    </aside>
  );
}

function Head({ icon: Icon, avatar, title, sub, right }: { icon?: LucideIcon; avatar?: { name: string; avatar?: string }; title: string; sub?: string; right?: ReactNode }) {
  return (
    <div className="flex items-start gap-2.5 pr-6">
      {avatar ? <AgentAvatar name={avatar.name} avatar={avatar.avatar} size="sm" /> : Icon && (
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border bg-muted/40"><Icon className="h-4 w-4" /></div>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5"><span className="truncate text-sm font-semibold">{title}</span>{right}</div>
        {sub && <div className="truncate text-muted-foreground">{sub}</div>}
      </div>
    </div>
  );
}

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2 text-muted-foreground"><span className="font-medium uppercase tracking-wide">{title}</span>{action && <span className="ml-auto">{action}</span>}</div>
      {children}
    </section>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="rounded-lg border bg-muted/30 px-2.5 py-1.5">
      <div className="text-muted-foreground">{label}</div>
      <div className={cn("text-sm font-semibold tabular-nums", tone)}>{value}</div>
    </div>
  );
}

function OpenLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Button asChild size="sm" variant="outline" className="h-7 px-2 text-xs">
      <Link to={to}>{children}<ArrowUpRight className="h-3.5 w-3.5" /></Link>
    </Button>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-dashed p-2.5 text-muted-foreground">{children}</div>;
}

function Dot({ cat }: { cat: StepRow["cat"] }) {
  return <span className="h-1.5 w-1.5 shrink-0 rounded-pill" style={{ background: `var(--${CAT_TOKEN[cat]})` }} />;
}

function AgentDetail({ ctx, name, onSelect }: { ctx: WorldCtx; name: string; onSelect: (p: WorldPick) => void }) {
  const a = ctx.agents.find((x) => x.name === name);
  const live = runsOf(ctx, name);
  const done = ctx.snap.recent.filter((r) => r.agent === name);
  const tokens = [...live, ...done].reduce((s, r) => s + r.tokens, 0);
  const ok = done.filter((r) => r.outcome === "ok").length;
  const team = teamOf(ctx, name);
  return (
    <>
      <Head avatar={{ name, avatar: a?.identity?.avatar }} title={name} sub={[a?.role, team].filter(Boolean).join(" · ") || agentState(ctx, name)} />
      <div className="grid grid-cols-3 gap-1.5">
        <Stat label="Running" value={String(live.length)} tone={live.length ? "text-primary" : undefined} />
        <Stat label="Finished" value={done.length ? `${ok}/${done.length}` : "—"} tone={done.length && ok < done.length ? "text-warning" : "text-success"} />
        <Stat label="Tokens" value={tokens ? formatTokens(tokens) : "—"} />
      </div>
      <Section title="Now">
        {live.length ? live.map((r) => <RunCard key={r.taskId} run={r} now={ctx.now} onClick={() => onSelect({ kind: "run", id: r.taskId })} />) : <Empty>{agentState(ctx, name)}</Empty>}
      </Section>
      {done.length > 0 && (
        <Section title="Finished in this session">
          {done.slice(0, 4).map((r) => <RunCard key={r.taskId} run={r} now={ctx.now} onClick={() => onSelect({ kind: "run", id: r.taskId })} />)}
        </Section>
      )}
      <div className="flex flex-wrap gap-1.5">
        <OpenLink to={`/agents/${encodeURIComponent(name)}`}>Open agent</OpenLink>
        {a?.model && <span className="self-center truncate text-muted-foreground">{a.model}</span>}
      </div>
    </>
  );
}

function RunDetail({ ctx, id, onSelect }: { ctx: WorldCtx; id: string; onSelect: (p: WorldPick) => void }) {
  const r = allRuns(ctx).find((x) => x.taskId === id);
  if (!r) return <><Head icon={Boxes} title="Run" sub={id} /><Empty>This run is no longer in the view.</Empty><OpenLink to={`/tasks/${encodeURIComponent(id)}`}>Open task</OpenLink></>;
  const done = r.endedAt !== undefined;
  const comp = ctx.computerOf(r);
  const mix = Object.entries(r.mix).sort((a, b) => b[1] - a[1]);
  return (
    <>
      <Head avatar={{ name: r.agent, avatar: ctx.agents.find((a) => a.name === r.agent)?.identity?.avatar }} title={r.title || "Run"}
        sub={`${r.agent} · ${done ? (r.outcome === "ok" ? "done" : "failed") : r.asking ? "asks you" : `running for ${ago(ctx.now - r.startedAt)}`}`} />
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onSelect({ kind: "agent", id: r.agent })}>{r.agent}</Button>
        {comp && ctx.mode === "map" && <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onSelect({ kind: "computer", id: comp })}><Monitor className="h-3.5 w-3.5" />{comp}</Button>}
      </div>
      <div className="grid grid-cols-3 gap-1.5">
        <Stat label="Steps" value={String(r.rows.reduce((s, x) => s + x.count, 0))} />
        <Stat label="Tokens" value={r.tokens ? formatTokens(r.tokens) : "—"} />
        <Stat label="Delivered" value={String(r.deliveries)} tone={r.deliveries ? "text-success" : undefined} />
      </div>
      {mix.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {mix.map(([cat, n]) => <span key={cat} className="flex items-center gap-1 rounded-pill border px-2 py-0.5"><Dot cat={cat as StepRow["cat"]} />{CATEGORY_LABEL[cat as StepRow["cat"]]} {n}</span>)}
        </div>
      )}
      <Section title="Steps">
        {r.rows.length ? r.rows.slice(0, 24).map((row) => (
          <div key={row.id} className="flex items-center gap-1.5">
            <Dot cat={row.cat} />
            <span className="min-w-0 flex-1 truncate">{row.text}</span>
            {row.count > 1 && <span className="text-muted-foreground">×{row.count}</span>}
            <span className="shrink-0 tabular-nums text-muted-foreground">{ago(ctx.now - row.at)}</span>
          </div>
        )) : <Empty>No steps yet.</Empty>}
      </Section>
      <div><OpenLink to={`/tasks/${encodeURIComponent(r.taskId)}`}>Open task</OpenLink></div>
    </>
  );
}

function ComputerDetail({ ctx, id, onSelect, store, onLiveScreen, onGoToScreen }: {
  ctx: WorldCtx; id: string; onSelect: (p: WorldPick) => void; store: Pick<UseComputersReturn, "upsert" | "drop" | "refresh">;
  onLiveScreen?: (computerId: string, canvas: HTMLCanvasElement | null) => void; onGoToScreen?: (computerId: string) => void;
}) {
  const { busy, pending, setPending, run, confirm } = useComputerActions(store);
  // the confirmation opens over the page: leave full screen so it can be seen
  useEffect(() => { if (pending && document.fullscreenElement) void document.exitFullscreen().catch(() => {}); }, [pending]);
  const c = ctx.computers.find((x) => x.id === id);
  if (!c) return <><Head icon={Monitor} title={id} sub="computer" /><Empty>This computer is not in the list any more.</Empty></>;
  const actions = availableActions(c);
  const isBusy = busy === c.id;
  const on = ctx.snap.runs.filter((r) => ctx.computerOf(r) === c.id);
  const others = (c.concurrency?.agents ?? []).filter((a) => a.running > 0 && !on.some((r) => r.agent === a.name));
  const live = c.kind === "daytona" && c.providerApi === "v2" && c.status !== "deleted";
  const page = `/computers/${encodeURIComponent(c.id)}`;
  return (
    <>
      <Head icon={c.kind === "host" ? Monitor : Cpu} title={c.name} sub={`${kindLabel(c)}${c.builtin ? "" : ` · ${c.id}`}`} right={<StatusBadge computer={c} live short />} />
      {(actions.length > 0 || !c.builtin) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {actions.map((action) => {
            const Icon = ACTION_META[action].icon;
            const label = actionLabel(c, action);
            return (
              <Button key={action} size="sm" className="h-7 px-2 text-xs" variant={PRIMARY_ACTIONS.has(action) ? "default" : "outline"} disabled={isBusy}
                onClick={() => void run(c, action)} aria-label={`${label} ${c.name}`}>
                {isBusy && action === actions[0] ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Icon className="h-3.5 w-3.5" />} {label}
              </Button>
            );
          })}
          <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => void store.refresh(true, true)} aria-label="Refresh status"><RefreshCw className="h-3.5 w-3.5" /></Button>
        </div>
      )}
      {c.broken && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-destructive">It cannot start any more: {c.broken.reason}</p>}
      {!c.broken && c.lastError && c.status === "error" && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-destructive">{c.lastError}</p>}
      <Section title="Working on it">
        {on.length || others.length ? (
          <>
            {on.map((r) => <RunCard key={r.taskId} run={r} now={ctx.now} onClick={() => onSelect({ kind: "run", id: r.taskId })} />)}
            {others.map((a) => (
              <button key={a.name} type="button" onClick={() => onSelect({ kind: "agent", id: a.name })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
                <AgentAvatar name={a.name} size="xs" /><span className="font-medium">{a.name}</span><span className="ml-auto text-muted-foreground">{plural(a.running, "run")}</span>
              </button>
            ))}
          </>
        ) : <Empty>No agent is working on it now.</Empty>}
      </Section>
      {live && (
        <Section title="Live" action={onGoToScreen
          ? <button type="button" onClick={() => onGoToScreen(c.id)} className="inline-flex items-center gap-1 rounded-pill px-1.5 font-medium text-primary hover:bg-accent"><Monitor className="h-3 w-3" />On its screen</button>
          : <span>watch, take control</span>}>
          <Suspense fallback={<div className="flex h-40 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-primary" /></div>}>
            <LazyLivePanel computerId={c.id} onScreen={onLiveScreen ? (cv) => onLiveScreen(c.id, cv) : undefined} />
          </Suspense>
        </Section>
      )}
      <div className="flex flex-wrap gap-1.5">
        <OpenLink to={page}>Open computer</OpenLink>
        {!c.builtin && <OpenLink to={`${page}?tab=terminal`}>Terminal</OpenLink>}
        {!c.builtin && <OpenLink to={`${page}?tab=files`}>Files</OpenLink>}
      </div>
      <ComputerConfirmDialog pending={pending} onCancel={() => setPending(null)} onConfirm={() => void confirm()} />
    </>
  );
}

function TaskRow({ ctx, t, onSelect }: { ctx: WorldCtx; t: { id: string; title: string; status: string; assignTo: string; updatedAt: string }; onSelect: (p: WorldPick) => void }) {
  return (
    <button type="button" onClick={() => onSelect({ kind: "task", id: t.id })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
      <AgentAvatar name={t.assignTo} size="xs" />
      <span className="min-w-0 flex-1 truncate">{t.title}</span>
      <span className={cn("shrink-0", statusTone(t.status))}>{statusLabel(t.status)}</span>
      <span className="shrink-0 tabular-nums text-muted-foreground">{ago(ctx.now - Date.parse(t.updatedAt))}</span>
    </button>
  );
}

function TaskDetail({ ctx, id, onSelect }: { ctx: WorldCtx; id: string; onSelect: (p: WorldPick) => void }) {
  const listed = ctx.tasks.find((x) => x.id === id);
  const { task: full, loading } = useFullTask(id, listed?.updatedAt);
  const t = full ?? listed;
  if (!t) return <><Head icon={ListChecks} title="Task" sub={id} />{loading ? <Empty>Loading…</Empty> : <Empty>This task is not available.</Empty>}</>;
  const runs = runsNewestFirst(full);
  const live = ctx.snap.runs.find((r) => r.taskId === t.id);
  const mission = t.missionId ? ctx.missions.find((m) => m.id === t.missionId) : undefined;
  const tokens = runs.reduce((s, r) => s + (r.cost?.tokens ?? 0), 0);
  const usd = runs.reduce((s, r) => s + (r.cost?.modelUsd ?? 0) + (r.cost?.harnessUsd ?? 0), 0);
  return (
    <>
      <Head icon={ListChecks} title={t.title} sub={`${t.assignTo} · ${statusLabel(t.status)} · updated ${ago(ctx.now - Date.parse(t.updatedAt))} ago`} />
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onSelect({ kind: "agent", id: t.assignTo })}><AgentAvatar name={t.assignTo} size="xs" />{t.assignTo}</Button>
        {mission && <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onSelect({ kind: "mission", id: mission.id })}><Flag className="h-3.5 w-3.5" />{mission.name}</Button>}
        {live && <Button size="sm" className="h-7 px-2 text-xs" onClick={() => onSelect({ kind: "run", id: live.taskId })}>Watch it live</Button>}
      </div>
      <div className="grid grid-cols-3 gap-1.5">
        <Stat label="Runs" value={full ? String(runs.length) : "…"} />
        <Stat label="Tokens" value={tokens ? formatTokens(tokens) : "—"} />
        <Stat label="Cost" value={usd ? `$${usd.toFixed(2)}` : "—"} />
      </div>
      {t.failure && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-destructive">{t.failure.reason}</p>}
      <Section title="Executions" action={<span>click one to see where it ran</span>}>
        {runs.length ? runs.slice(0, 12).map((r, i) => <ExecRow key={r.runId} ctx={ctx} taskId={t.id} run={r} n={runs.length - i} onSelect={onSelect} />)
          : loading ? <Empty>Loading…</Empty> : <Empty>It has not run yet.</Empty>}
      </Section>
      {t.description && <Section title="What it asks"><p className="line-clamp-6 whitespace-pre-wrap text-muted-foreground">{t.description}</p></Section>}
      <div><OpenLink to={`/tasks/${encodeURIComponent(t.id)}`}>Open task</OpenLink></div>
    </>
  );
}

type RunCtx = NonNullable<ReturnType<typeof runsNewestFirst>>[number];

const runUsd = (r: RunCtx) => (r.cost?.modelUsd ?? 0) + (r.cost?.harnessUsd ?? 0);

function runTone(status: RunCtx["status"]): string {
  return status === "completed" ? "text-success" : status === "running" ? "text-primary" : status === "failed" || status === "killed" ? "text-destructive" : "text-muted-foreground";
}

function ExecRow({ ctx, taskId, run, n, onSelect }: { ctx: WorldCtx; taskId: string; run: RunCtx; n: number; onSelect: (p: WorldPick) => void }) {
  const start = Date.parse(run.startedAt); const end = run.endedAt ? Date.parse(run.endedAt) : ctx.now;
  return (
    <button type="button" onClick={() => onSelect({ kind: "exec", id: execId(taskId, run.runId) })} className="flex flex-col gap-0.5 rounded-lg border p-2 text-left hover:bg-accent/60">
      <div className="flex items-center gap-2">
        <History className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="font-medium">#{n}{run.continuation ? " · continued" : ""}</span>
        <span className={cn("ml-auto", runTone(run.status))}>{run.status}</span>
        <span className="tabular-nums text-muted-foreground">{ago(ctx.now - start)} ago</span>
      </div>
      <div className="flex flex-wrap gap-x-2 text-muted-foreground">
        <span>{run.agent ?? "—"}</span>
        <span className="flex items-center gap-1"><Monitor className="h-3 w-3" />{run.computer.name ?? run.computer.id}</span>
        {run.model && <span className="truncate">{run.model}</span>}
        <span>{duration(end - start)}</span>
        {run.cost?.tokens ? <span>{formatTokens(run.cost.tokens)} tokens</span> : null}
      </div>
    </button>
  );
}

function ExecDetail({ ctx, id, onSelect }: { ctx: WorldCtx; id: string; onSelect: (p: WorldPick) => void }) {
  const { taskId, runId } = parseExec(id);
  const listed = ctx.tasks.find((x) => x.id === taskId);
  const { task, loading } = useFullTask(taskId, listed?.updatedAt);
  const runs = runsNewestFirst(task);
  const i = runs.findIndex((r) => r.runId === runId);
  const run = runs[i];
  if (!run) return <><Head icon={History} title="Execution" sub={taskId} />{loading ? <Empty>Loading…</Empty> : <Empty>This execution is not available.</Empty>}</>;
  const start = Date.parse(run.startedAt); const end = run.endedAt ? Date.parse(run.endedAt) : ctx.now;
  const comp = ctx.computers.find((c) => c.id === run.computer.id);
  const agent = run.agent ?? task?.assignTo ?? "";
  return (
    <>
      <Head avatar={{ name: agent, avatar: ctx.agents.find((a) => a.name === agent)?.identity?.avatar }} title={`Execution #${runs.length - i}`}
        sub={`${task?.title ?? taskId}`} right={<span className={runTone(run.status)}>{run.status}</span>} />
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onSelect({ kind: "task", id: taskId })}><ListChecks className="h-3.5 w-3.5" />Task</Button>
        {comp && <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onSelect({ kind: "computer", id: comp.id })}><Monitor className="h-3.5 w-3.5" />{comp.name}</Button>}
        {agent && <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onSelect({ kind: "agent", id: agent })}>{agent}</Button>}
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        <Stat label="Started" value={new Date(start).toLocaleString()} />
        <Stat label="Lasted" value={duration(end - start)} />
        <Stat label="Computer" value={run.computer.name ?? run.computer.id} />
        <Stat label="Engine" value={[run.engine, run.model].filter(Boolean).join(" · ") || "—"} />
        <Stat label="Tokens" value={run.cost?.tokens ? formatTokens(run.cost.tokens) : "—"} />
        <Stat label="Cost" value={runUsd(run) > 0 ? `$${runUsd(run).toFixed(2)}` : "—"} />
      </div>
      {runs.length > 1 && (
        <Section title="Other executions">
          {runs.map((r, k) => k === i ? null : <ExecRow key={r.runId} ctx={ctx} taskId={taskId} run={r} n={runs.length - k} onSelect={onSelect} />)}
        </Section>
      )}
      <div><OpenLink to={`/tasks/${encodeURIComponent(taskId)}`}>Open task</OpenLink></div>
    </>
  );
}

function MissionDetail({ ctx, id, onSelect }: { ctx: WorldCtx; id: string; onSelect: (p: WorldPick) => void }) {
  const m = ctx.missions.find((x) => x.id === id);
  if (!m) return <><Head icon={Flag} title="Mission" sub={id} /><Empty>This mission is not available.</Empty></>;
  const ts = missionTasks(ctx, id).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const by = (k: string) => ts.filter((t) => columnOf(t.status) === k).length;
  return (
    <>
      <Head icon={Flag} title={m.name} sub={`${m.status}${m.schedule ? ` · ${m.schedule}` : ""}`} />
      <div className="grid grid-cols-5 gap-1">
        {TASK_COLUMNS.map((c) => <Stat key={c.key} label={c.title} value={String(by(c.key))} tone={by(c.key) ? statusTone(c.statuses[0]) : undefined} />)}
      </div>
      <Section title="Tasks">
        {ts.length ? ts.slice(0, 30).map((t) => <TaskRow key={t.id} ctx={ctx} t={t} onSelect={onSelect} />) : <Empty>No task of this mission in the period.</Empty>}
      </Section>
      <div><OpenLink to={`/missions/${encodeURIComponent(m.id)}`}>Open mission</OpenLink></div>
    </>
  );
}

function DataDetail({ ctx, id }: { ctx: WorldCtx; id: string }) {
  const d = ctx.data.find((x) => x.id === id);
  if (!d) return <><Head icon={Database} title="Data source" sub={id} /><Empty>This source is not available.</Empty></>;
  const s = d.stats;
  return (
    <>
      <Head icon={Database} title={d.name} sub={`${d.kind} · ${d.environment}${d.description ? ` · ${d.description}` : ""}`} />
      {s ? (
        <div className="grid grid-cols-3 gap-1.5">
          <Stat label="Weight" value={formatBytes(s.sizeBytes)} tone="text-info" />
          <Stat label="Schemas" value={String(s.schemas)} />
          <Stat label="Tables" value={String(s.tables)} />
          <Stat label="Views" value={String(s.views)} />
          <Stat label="Rows" value={s.rows !== undefined ? s.rows.toLocaleString() : "—"} />
          <Stat label="Agents" value={String(d.grants.length)} />
        </div>
      ) : <Empty>Measuring…</Empty>}
      {s && s.largest.length > 0 && (
        <Section title="Largest tables">
          {s.largest.slice(0, 10).map((t) => (
            <div key={`${t.namespace ?? ""}.${t.name}`} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono">{t.name}</span>
              {t.rows !== undefined && <span className="tabular-nums text-muted-foreground">{t.rows.toLocaleString()} rows</span>}
              <span className="w-16 text-right tabular-nums">{formatBytes(t.sizeBytes)}</span>
            </div>
          ))}
        </Section>
      )}
      {d.grants.length > 0 && (
        <Section title="Who may use it">
          <div className="flex flex-wrap gap-1">{d.grants.map((g) => <span key={g.id} className="rounded-pill border px-2 py-0.5">{g.agent} · {g.capabilities.join("/")}</span>)}</div>
        </Section>
      )}
      <div><OpenLink to={`/data?source=${encodeURIComponent(d.id)}`}>Open data</OpenLink></div>
    </>
  );
}

function ConnectorDetail({ ctx, id, onSelect }: { ctx: WorldCtx; id: string; onSelect: (p: WorldPick) => void }) {
  const c = ctx.connectors.find((x) => x.id === id);
  if (!c) return <><Head icon={Plug} title="Connector" sub={id} /><Empty>This connector is not available.</Empty></>;
  const rows = connectorRows(ctx, c.id);
  const users = [...new Set(rows.filter((r) => ctx.snap.runs.some((x) => x.taskId === r.taskId)).map((r) => r.agent))];
  const access = c.access.agents === "*" ? "every agent" : plural(c.access.agents.length, "agent");
  return (
    <>
      <Head icon={Plug} title={c.name} sub={`${c.enabled ? "on" : "off"} · ${access}${c.description ? ` · ${c.description}` : ""}`} />
      <div className="grid grid-cols-2 gap-1.5">
        <Stat label="Calls" value={String(rows.reduce((s, r) => s + r.count, 0))} />
        <Stat label="Using it now" value={String(users.length)} tone={users.length ? "text-primary" : undefined} />
      </div>
      <Section title="Recent calls">
        {rows.length ? rows.slice(0, 16).map((row) => (
          <button key={`${row.taskId}-${row.id}`} type="button" onClick={() => onSelect({ kind: "task", id: row.taskId })} className="flex items-center gap-1.5 rounded-md px-1 py-0.5 text-left hover:bg-accent/60">
            <span className="shrink-0 font-medium">{row.agent}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{row.tool.replace(`mcp__${c.id}__`, "")}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{ago(ctx.now - row.at)}</span>
          </button>
        )) : <Empty>No calls since the page opened. They appear here as agents use it.</Empty>}
      </Section>
      <div><OpenLink to="/connectors">Open connectors</OpenLink></div>
    </>
  );
}

function FilesDetail({ ctx, id }: { ctx: WorldCtx; id: string }) {
  const r = ctx.files.find((x) => x.id === id);
  if (!r) return <><Head icon={FolderOpen} title="Files" sub={id} /><Empty>This folder is not available.</Empty></>;
  return (
    <>
      <Head icon={FolderOpen} title={r.name} sub={r.description ?? r.path} />
      <div className="grid grid-cols-2 gap-1.5">
        <Stat label="Weight" value={formatBytes(r.totalSize)} tone="text-primary" />
        <Stat label="Files" value={r.totalFiles !== undefined ? r.totalFiles.toLocaleString("en-US") : "—"} />
      </div>
      {r.absolutePath && <p className="break-all font-mono text-muted-foreground">{r.absolutePath}</p>}
      {r.kind === "volume" && <p className="text-muted-foreground">Storage volume{r.volumeKind ? ` · ${r.volumeKind}` : ""}{r.browsable === false ? " · not browsable from this server" : ""}</p>}
      <div><OpenLink to={`/files?path=${encodeURIComponent(r.path)}`}>Open in Files</OpenLink></div>
    </>
  );
}

function ScheduleDetail({ ctx, id, onSelect }: { ctx: WorldCtx; id: string; onSelect: (p: WorldPick) => void }) {
  const sc = ctx.schedules.find((x) => x.id === id);
  if (!sc) return <><Head icon={AlarmClock} title="Schedule" sub={id} /><Empty>This schedule is not available.</Empty></>;
  const m = ctx.missions.find((x) => x.id === sc.missionId);
  return (
    <>
      <Head icon={AlarmClock} title={scheduleName(ctx, sc)} sub={`${sc.expression} · ${sc.recurring ? "recurring" : "once"}${sc.enabled ? "" : " · paused"}`} />
      <div className="grid grid-cols-2 gap-1.5">
        <Stat label="Next run" value={sc.nextRunAt && sc.enabled ? `in ${ago(Date.parse(sc.nextRunAt) - ctx.now)}` : "—"} />
        <Stat label="Last run" value={sc.lastRunAt ? `${ago(ctx.now - Date.parse(sc.lastRunAt))} ago` : "never"} tone={sc.lastOutcome === "failed" ? "text-destructive" : sc.lastOutcome === "completed" ? "text-success" : undefined} />
      </div>
      {sc.lastOutcome && <p className="text-muted-foreground">Last outcome: {sc.lastOutcome}{sc.lastError ? ` · ${sc.lastError}` : ""}</p>}
      {sc.missedRuns ? <p className="text-muted-foreground">{plural(sc.missedRuns, "run")} missed while the server was down.</p> : null}
      <div className="flex flex-wrap gap-1.5">
        {m && <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onSelect({ kind: "mission", id: m.id })}>Its mission</Button>}
        <OpenLink to="/schedules">Open schedules</OpenLink>
      </div>
    </>
  );
}

function TriggerDetail({ ctx, id }: { ctx: WorldCtx; id: string }) {
  const t = ctx.triggers.find((x) => x.id === id);
  if (!t) return <><Head icon={Webhook} title="Trigger" sub={id} /><Empty>This trigger is not available.</Empty></>;
  const c = t.stats.counts;
  return (
    <>
      <Head icon={Webhook} title={t.name} sub={`${t.enabled ? "on" : "off"}${t.description ? ` · ${t.description}` : ""}`} />
      <div className="grid grid-cols-3 gap-1.5">
        <Stat label="Deliveries" value={String(t.stats.total)} />
        <Stat label="Accepted" value={String(c.accepted ?? 0)} tone="text-success" />
        <Stat label="Rejected" value={String(c.rejected ?? 0)} tone={c.rejected ? "text-destructive" : undefined} />
      </div>
      <p className="text-muted-foreground">{t.stats.lastDeliveryAt ? `Last delivery ${ago(ctx.now - Date.parse(t.stats.lastDeliveryAt))} ago (${t.stats.lastStatus})` : "No delivery yet"} · {plural(t.actions?.length ?? 0, "action")}</p>
      <p className="break-all font-mono text-muted-foreground">{t.path}</p>
      <div><OpenLink to="/triggers">Open triggers</OpenLink></div>
    </>
  );
}

function PlaceDetail({ ctx, k, onSelect }: { ctx: WorldCtx; k: PlaceKey; onSelect: (p: WorldPick) => void }) {
  if (k === "tasks") {
    const sorted = [...ctx.tasks].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return (
      <>
        <Head icon={ListChecks} title="Tasks" sub={`${ctx.tasks.length} · ${ctx.period}`} />
        <div className="grid grid-cols-5 gap-1">
          {TASK_COLUMNS.map((c) => { const n = ctx.tasks.filter((t) => columnOf(t.status) === c.key).length; return <Stat key={c.key} label={c.title} value={String(n)} tone={n ? statusTone(c.statuses[0]) : undefined} />; })}
        </div>
        <Section title="Latest">{sorted.slice(0, 30).map((t) => <TaskRow key={t.id} ctx={ctx} t={t} onSelect={onSelect} />)}</Section>
        <div><OpenLink to="/tasks">Open tasks</OpenLink></div>
      </>
    );
  }
  if (k === "missions") return (
    <>
      <Head icon={Flag} title="Missions" sub={plural(ctx.missions.length, "mission")} />
      <Section title="Active">
        {ctx.missions.length ? ctx.missions.map((m) => {
          const ts = missionTasks(ctx, m.id); const done = ts.filter((t) => t.status === "done").length;
          return (
            <button key={m.id} type="button" onClick={() => onSelect({ kind: "mission", id: m.id })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
              <Flag className="h-3.5 w-3.5 text-muted-foreground" /><span className="min-w-0 flex-1 truncate font-medium">{m.name}</span>
              <span className="text-muted-foreground">{m.status} · {done}/{ts.length}</span>
            </button>
          );
        }) : <Empty>No active mission.</Empty>}
      </Section>
      <div><OpenLink to="/missions">Open missions</OpenLink></div>
    </>
  );
  if (k === "data") return (
    <>
      <Head icon={Database} title="Data" sub={`${plural(ctx.data.length, "source")} · ${formatBytes(ctx.data.reduce((s, d) => s + (d.stats?.sizeBytes ?? 0), 0))}`} />
      <Section title="Sources">
        {ctx.data.map((d) => (
          <button key={d.id} type="button" onClick={() => onSelect({ kind: "data", id: d.id })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
            <Database className="h-3.5 w-3.5 text-muted-foreground" /><span className="min-w-0 flex-1 truncate font-medium">{d.name}</span>
            <span className="text-muted-foreground">{d.stats ? `${formatBytes(d.stats.sizeBytes)} · ${plural(d.stats.tables, "table")}` : d.kind}</span>
          </button>
        ))}
      </Section>
      {ctx.data.length > PLACE_MAX.data && <p className="text-muted-foreground">The map shows the first {PLACE_MAX.data}.</p>}
      <div><OpenLink to="/data">Open data</OpenLink></div>
    </>
  );
  if (k === "files") return (
    <>
      <Head icon={FolderOpen} title="Files" sub={`${plural(ctx.files.reduce((s, r) => s + (r.totalFiles ?? 0), 0), "file")} · ${formatBytes(ctx.files.reduce((s, r) => s + (r.totalSize ?? 0), 0))}`} />
      <Section title="Roots">
        {ctx.files.map((r) => (
          <button key={r.id} type="button" onClick={() => onSelect({ kind: "files", id: r.id })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
            <FolderOpen className="h-3.5 w-3.5 text-muted-foreground" /><span className="min-w-0 flex-1 truncate font-medium">{r.name}</span>
            <span className="text-muted-foreground">{r.totalSize !== undefined ? `${plural(r.totalFiles ?? 0, "file")} · ${formatBytes(r.totalSize)}` : r.description}</span>
          </button>
        ))}
      </Section>
      <div><OpenLink to="/files">Open files</OpenLink></div>
    </>
  );
  if (k === "skills") {
    const sorted = [...ctx.skills].sort((a, b) => b.assignedTo.length - a.assignedTo.length || a.name.localeCompare(b.name));
    return (
      <>
        <Head icon={BookOpen} title="Skills" sub={`${plural(ctx.skills.length, "skill")} · ${ctx.skills.filter((x) => x.assignedTo.length).length} in use`} />
        <Section title="By how many agents use them">
          {sorted.map((x) => (
            <Link key={x.name} to={`/skills/${encodeURIComponent(x.name)}`} className="flex items-center gap-2 rounded-lg border p-2 hover:bg-accent/60">
              <BookOpen className="h-3.5 w-3.5 text-muted-foreground" /><span className="min-w-0 flex-1 truncate font-medium">{x.name}</span>
              <span className="truncate text-muted-foreground">{x.assignedTo.length ? x.assignedTo.slice(0, 3).join(", ") + (x.assignedTo.length > 3 ? ` +${x.assignedTo.length - 3}` : "") : "no agent"}</span>
            </Link>
          ))}
        </Section>
        <div><OpenLink to="/skills">Open skills</OpenLink></div>
      </>
    );
  }
  if (k === "automations") return (
    <>
      <Head icon={AlarmClock} title="Automations" sub={`${plural(ctx.schedules.length, "schedule")} · ${plural(ctx.triggers.length, "trigger")}`} />
      <Section title="Schedules">
        {ctx.schedules.length ? ctx.schedules.map((sc) => (
          <button key={sc.id} type="button" onClick={() => onSelect({ kind: "schedule", id: sc.id })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
            <AlarmClock className="h-3.5 w-3.5 text-muted-foreground" /><span className="min-w-0 flex-1 truncate font-medium">{scheduleName(ctx, sc)}</span>
            <span className="text-muted-foreground">{sc.enabled ? sc.expression : "paused"}</span>
          </button>
        )) : <Empty>No schedule.</Empty>}
      </Section>
      <Section title="Triggers">
        {ctx.triggers.length ? ctx.triggers.map((t) => (
          <button key={t.id} type="button" onClick={() => onSelect({ kind: "trigger", id: t.id })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
            <Webhook className="h-3.5 w-3.5 text-muted-foreground" /><span className="min-w-0 flex-1 truncate font-medium">{t.name}</span>
            <span className="text-muted-foreground">{t.enabled ? plural(t.stats.total, "delivery", "deliveries") : "off"}</span>
          </button>
        )) : <Empty>No trigger.</Empty>}
      </Section>
      <div className="flex gap-1.5"><OpenLink to="/schedules">Open schedules</OpenLink><OpenLink to="/triggers">Open triggers</OpenLink></div>
    </>
  );
  if (k === "connectors") return (
    <>
      <Head icon={Plug} title="Connectors" sub={`${ctx.connectors.filter((c) => c.enabled).length} on of ${ctx.connectors.length}`} />
      <Section title="All">
        {ctx.connectors.map((c) => (
          <button key={c.id} type="button" onClick={() => onSelect({ kind: "connector", id: c.id })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
            <Plug className="h-3.5 w-3.5 text-muted-foreground" /><span className="min-w-0 flex-1 truncate font-medium">{c.name}</span>
            <span className={c.enabled ? "text-success" : "text-muted-foreground"}>{c.enabled ? "on" : "off"}</span>
          </button>
        ))}
      </Section>
      <div><OpenLink to="/connectors">Open connectors</OpenLink></div>
    </>
  );
  return (
    <>
      <Head icon={Stamp} title="Approvals" sub={ctx.approvals.length ? `${ctx.approvals.length} waiting for you` : "nothing waiting"} />
      <Section title="Waiting">
        {ctx.approvals.length ? ctx.approvals.map((a) => (
          <button key={a.id} type="button" onClick={() => a.taskId && onSelect({ kind: "task", id: a.taskId })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
            <Stamp className="h-3.5 w-3.5 text-muted-foreground" /><span className="min-w-0 flex-1 truncate font-medium">{a.gateName}</span>
            <span className="tabular-nums text-muted-foreground">{ago(ctx.now - Date.parse(a.requestedAt))}</span>
          </button>
        )) : <Empty>Nothing is waiting for a decision.</Empty>}
      </Section>
      <div><OpenLink to="/approvals">Open approvals</OpenLink></div>
    </>
  );
}

function InstanceDetail({ ctx }: { ctx: WorldCtx }) {
  const on = ctx.computers.filter((c) => c.status === "running").length;
  const results = ctx.snap.recent.length;
  return (
    <>
      <Head icon={Boxes} title={ctx.instanceName} sub={ctx.instanceSub} />
      <div className="grid grid-cols-2 gap-1.5">
        <Stat label="Agents" value={String(ctx.agents.length)} />
        <Stat label="Teams" value={String(ctx.teams.length)} />
        <Stat label="Computers on" value={`${on}/${ctx.computers.length}`} tone={on ? "text-success" : undefined} />
        <Stat label="Working now" value={String(ctx.snap.runs.length)} tone={ctx.snap.runs.length ? "text-primary" : undefined} />
        <Stat label="Pace" value={`${PACE_LABEL[ctx.pace.level]} · ${ctx.pace.callsPerMinute}/min`} />
        <Stat label="Efficacy" value={results ? `${Math.round(ctx.pace.efficacy * 100)}%` : "—"} tone={ctx.pace.efficacy > 0.75 ? "text-success" : ctx.pace.efficacy > 0.45 ? "text-warning" : "text-destructive"} />
      </div>
      {ctx.todayLabel && <p className="text-muted-foreground">Today: {ctx.todayLabel}</p>}
      <div className="flex flex-wrap gap-1.5"><OpenLink to="/costs">Costs</OpenLink><OpenLink to="/computers">Computers</OpenLink></div>
    </>
  );
}

function BoardDetail({ ctx }: { ctx: WorldCtx }) {
  return (
    <>
      <Head icon={Coins} title="Costs and tokens" sub="today · live from the Costs page" />
      {ctx.costs ? (
        <div className="grid grid-cols-2 gap-1.5">
          {ctx.costs.columns.map((c) => (
            <div key={c.label} className="rounded-lg border bg-muted/30 px-2.5 py-2">
              <div className="text-muted-foreground">{c.label}</div>
              <div className="text-base font-semibold tabular-nums">{c.value}</div>
              <div className="text-muted-foreground">{c.sub}</div>
            </div>
          ))}
        </div>
      ) : <Empty>Loading today's numbers…</Empty>}
      {ctx.costs?.foot && <p className="text-muted-foreground">{ctx.costs.foot}</p>}
      <div><OpenLink to="/costs">Open costs</OpenLink></div>
    </>
  );
}

function TrayDetail({ ctx, onSelect }: { ctx: WorldCtx; onSelect: (p: WorldPick) => void }) {
  const runs = allRuns(ctx).filter((r) => r.deliveries > 0);
  return (
    <>
      <Head icon={PackageCheck} title="Deliveries" sub="files, images and links the agents handed over" />
      <div className="grid grid-cols-2 gap-1.5">
        <Stat label="Delivered" value={String(ctx.snap.deliveries)} tone="text-success" />
        <Stat label="Streak" value={ctx.snap.streak > 1 ? `×${ctx.snap.streak}` : "—"} />
      </div>
      <Section title="From">
        {runs.length ? runs.map((r) => <RunCard key={r.taskId} run={r} now={ctx.now} onClick={() => onSelect({ kind: "run", id: r.taskId })} />) : <Empty>Nothing delivered since the page opened.</Empty>}
      </Section>
    </>
  );
}

function TeamDetail({ ctx, name, onSelect }: { ctx: WorldCtx; name: string; onSelect: (p: WorldPick) => void }) {
  const t = ctx.teams.find((x) => x.name === name);
  if (!t) return null;
  return (
    <>
      <Head icon={Users} title={t.name} sub={plural(t.agents.length, "agent")} />
      <Section title="Agents">
        {t.agents.map((a) => {
          const live = runsOf(ctx, a.name);
          return (
            <button key={a.name} type="button" onClick={() => onSelect({ kind: "agent", id: a.name })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
              <AgentAvatar name={a.name} avatar={ctx.agents.find((x) => x.name === a.name)?.identity?.avatar} size="xs" />
              <span className="font-medium">{a.name}</span>
              <span className={cn("ml-auto truncate", live.some((r) => r.asking) ? "text-destructive" : live.length ? "text-primary" : "text-muted-foreground")}>{agentState(ctx, a.name)}</span>
            </button>
          );
        })}
      </Section>
    </>
  );
}

export function RunCard({ run, now, onClick, active = false }: { run: RunView; now: number; onClick: () => void; active?: boolean }) {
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
          <Dot cat={row.cat} />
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
