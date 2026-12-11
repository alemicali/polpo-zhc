/**
 * What the 3D views show about the thing you clicked: a side panel with its context (an agent's
 * runs, a run's steps, a computer with the same controls as its page — start, stop, watch and take
 * control —, a connector's recent calls, the instance, today's costs, the deliveries, a team) and
 * the one-line tooltip shown while the pointer is on it.
 */
import { Suspense, lazy, useEffect, type ReactNode, type Ref } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, Boxes, Coins, Cpu, Loader2, Monitor, PackageCheck, Plug, RefreshCw, Users, X, type LucideIcon } from "lucide-react";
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
import { CAT_TOKEN, stationFor, type StationKey } from "./map-scene";
import { CATEGORY_LABEL, PACE_LABEL, formatTokens, type RunView, type StepRow } from "./world-model";
import { agentState, ago, allRuns, plural, runsOf, station, stationRows, teamOf, type WorldCtx } from "./world-describe";

const LazyLivePanel = lazy(() => import("@/components/computers/computer-live-panel").then((m) => ({ default: m.ComputerLivePanel })));

// ── panel ──

export function DetailPanel({ ctx, pick, onSelect, onClose, computerStore, panelRef }: {
  ctx: WorldCtx;
  pick: WorldPick;
  onSelect: (p: WorldPick) => void;
  onClose: () => void;
  computerStore: Pick<UseComputersReturn, "upsert" | "drop" | "refresh">;
  panelRef?: Ref<HTMLElement>;
}) {
  const wide = pick.kind === "computer";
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
        {pick.kind === "computer" && <ComputerDetail ctx={ctx} id={pick.id} onSelect={onSelect} store={computerStore} />}
        {pick.kind === "station" && <StationDetail ctx={ctx} k={pick.id as StationKey} onSelect={onSelect} />}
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

function ComputerDetail({ ctx, id, onSelect, store }: { ctx: WorldCtx; id: string; onSelect: (p: WorldPick) => void; store: Pick<UseComputersReturn, "upsert" | "drop" | "refresh"> }) {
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
        <Section title="Live" action={<span>watch, take control</span>}>
          <Suspense fallback={<div className="flex h-40 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-primary" /></div>}>
            <LazyLivePanel computerId={c.id} />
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

function StationDetail({ ctx, k, onSelect }: { ctx: WorldCtx; k: StationKey; onSelect: (p: WorldPick) => void }) {
  const s = station(k);
  if (!s) return null;
  if (k === "llm") {
    return (
      <>
        <Head icon={Plug} title={s.title} sub={s.sub} />
        <Section title="Thinking now">
          {ctx.snap.runs.length ? ctx.snap.runs.map((r) => {
            const a = ctx.agents.find((x) => x.name === r.agent);
            return (
              <button key={r.taskId} type="button" onClick={() => onSelect({ kind: "run", id: r.taskId })} className="flex items-center gap-2 rounded-lg border p-2 text-left hover:bg-accent/60">
                <AgentAvatar name={r.agent} avatar={a?.identity?.avatar} size="xs" /><span className="font-medium">{r.agent}</span>
                <span className="ml-auto truncate text-muted-foreground">{a?.model ?? "default model"}</span>
              </button>
            );
          }) : <Empty>No agent is running.</Empty>}
        </Section>
      </>
    );
  }
  const rows = stationRows(ctx, k);
  const users = [...new Set(ctx.snap.runs.filter((r) => r.rows[0] && stationFor(r.rows[0].cat, r.rows[0].tool) === k).map((r) => r.agent))];
  const calls = rows.reduce((sum, r) => sum + r.count, 0);
  return (
    <>
      <Head icon={Plug} title={s.title} sub={s.sub} />
      <div className="grid grid-cols-2 gap-1.5">
        <Stat label="Calls" value={String(calls)} />
        <Stat label="Using it now" value={String(users.length)} tone={users.length ? "text-primary" : undefined} />
      </div>
      {users.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {users.map((u) => <Button key={u} size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onSelect({ kind: "agent", id: u })}><AgentAvatar name={u} size="xs" />{u}</Button>)}
        </div>
      )}
      <Section title="Recent calls">
        {rows.length ? rows.slice(0, 16).map((row) => (
          <button key={`${row.taskId}-${row.id}`} type="button" onClick={() => onSelect({ kind: "run", id: row.taskId })} className="flex items-center gap-1.5 rounded-md px-1 py-0.5 text-left hover:bg-accent/60">
            <Dot cat={row.cat} /><span className="shrink-0 font-medium">{row.agent}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{row.text}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{ago(ctx.now - row.at)}</span>
          </button>
        )) : <Empty>No calls since the page opened. They appear here as agents use it.</Empty>}
      </Section>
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
