/**
 * Where and with what a task run executed (Task.runs): the engine with its official mark (Claude
 * Code, Codex, OpenCode, Polpo) and model, the harness authentication (Bedrock, Vertex AI, API key), the
 * computer (Daytona v0/v2, E2B, this server) with its live status, the browser egress (direct, or
 * a proxy through Tailscale), the harness session (new or resumed, bootstrap time), the cost
 * (the harness's estimate or the model's) against the budget, and the runs before it. A run of an
 * engine profile also shows the profile, the gateway it went through and how it was chosen, level by
 * level (instance → agent → mission → task → run).
 *
 * - RunContextCard: the task detail page, with what every run cost in all (TaskCostSummaryLine).
 * - TaskCostBadge: a task's total (every run, not the latest) for headers, rows and cards.
 * - EngineBadge / RunBadge: small marks for lists, cards and the activity feed.
 */
import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, ChevronRight, Coins, Globe, History, Server, Timer } from "lucide-react";
import type { TaskCost, TaskCostSummary, TaskRunContext, TaskRunSummary } from "@polpo-ai/react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { BrandIcon } from "@/components/shared/brand-icon";
import { StatusBadge } from "@/components/computers/status-badge";
import type { Computer } from "@/lib/computers-api";
import {
  agentEngineId, latestRun, AUTH_LABELS, authBrand, computerBrand, computerKindLabel, engineBrand, engineLabel, formatMs, formatUsd, modelLabel,
  openCodeProviderIcon,
} from "@/lib/run-context";
import { ProviderIcon } from "@/components/shared/provider-icon";
import { EngineMark, RunModelWithEngine } from "@/components/shared/model-with-engine";
import { runEngineInfo } from "@/lib/engine-mark";
import { hasRecordedCost, taskCostOf } from "@/lib/task-cost";
import { formatTokens } from "@/lib/mission-cost";
import { cn } from "@/lib/utils";
import { ProfileBadge } from "@/components/shared/profile-badge";
import { GATEWAY_KIND_LABELS, traceRows } from "@/lib/engines";

const STATUS_TONE: Record<TaskRunContext["status"], string> = {
  running: "border-status-running/30 bg-status-running/10 text-status-running",
  completed: "border-success/30 bg-success/10 text-success",
  failed: "border-destructive/30 bg-destructive/10 text-destructive",
  killed: "border-warning/30 bg-warning/10 text-warning",
  paused: "border-warning/30 bg-warning/10 text-warning",
  released: "border-border/60 bg-muted/40 text-muted-foreground",
};

/** An ephemeral machine's life (made for the run, deleted at its end). */
type MachineState = NonNullable<TaskRunContext["computer"]["state"]>;
const MACHINE_STATE_LABEL: Record<MachineState, string> = { provisioning: "Provisioning", running: "Machine running", destroyed: "Machine deleted", leaked: "Deletion pending" };
const MACHINE_STATE_TITLE: Record<MachineState, string> = {
  provisioning: "The machine for this run is being created",
  running: "The machine made for this run is running",
  destroyed: "The machine was deleted when the run ended",
  leaked: "The machine could not be deleted when the run ended: the server deletes it shortly",
};
const MACHINE_STATE_CLASS: Record<MachineState, string> = {
  provisioning: "border-status-running/30 bg-status-running/10 text-status-running",
  running: "border-status-running/30 bg-status-running/10 text-status-running",
  destroyed: "",
  leaked: "border-warning/30 bg-warning/10 text-warning",
};

/** An engine's mark (and optionally its name and model). Nothing for Polpo's engine unless `showPolpo`. */
export function EngineBadge({
  engine, model, withLabel = false, showPolpo = false, size = 14, className,
}: {
  engine: string | undefined;
  model?: string;
  withLabel?: boolean;
  showPolpo?: boolean;
  size?: number;
  className?: string;
}) {
  if ((!engine || engine === "polpo") && !showPolpo) return null;
  const name = engineLabel(engine);
  const m = modelLabel(model);
  const title = `${name}${m ? ` · ${m}` : ""}`;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", className)} title={title} data-testid="engine-badge" data-engine={engine ?? "polpo"}>
      <BrandIcon name={engineBrand(engine)} size={size} title={name} />
      {withLabel && <span className="truncate">{name}{m ? <span className="text-muted-foreground"> · {m}</span> : null}</span>}
    </span>
  );
}

/** The latest run's engine (when not Polpo's) and remote computer as small marks, with a tooltip. */
export function RunBadge({ run, size = 14, className }: { run: TaskRunSummary | undefined; size?: number; className?: string }) {
  if (!run) return null;
  const remote = run.computerKind !== "host";
  if (run.engine === "polpo" && !remote) return null;
  const where = run.computerKind === "ephemeral"
    ? `ephemeral ${run.provider ?? ""} sandbox`.replace("  ", " ")
    : run.computerKind === "host" ? "this server" : `${run.computerName ?? run.computerId} (${computerKindLabel({ kind: run.computerKind, provider: run.provider as "daytona" | "e2b" | undefined })})`;
  const m = modelLabel(run.model);
  const title = `${engineLabel(run.engine)}${m ? ` · ${m}` : ""} · on ${where}`;
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-0.5", className)} title={title} aria-label={title} data-testid="run-badge" data-engine={run.engine}>
      {run.engine !== "polpo" && <BrandIcon name={engineBrand(run.engine)} size={size} />}
      {remote && <BrandIcon name={computerBrand({ kind: run.computerKind, provider: run.provider as "daytona" | "e2b" | undefined })} size={size - 2} />}
    </span>
  );
}

/**
 * A task's engine mark for lists: its latest run (engine and remote computer), else the engine its
 * agent is set to (before the first run). Nothing for Polpo's engine on this server.
 */
export function TaskEngineBadge({
  task, agentEngine, size = 12, className,
}: {
  task: { runs?: TaskRunContext[]; lastRun?: TaskRunSummary };
  agentEngine?: unknown;
  size?: number;
  className?: string;
}) {
  const run = latestRun(task);
  if (run) return <RunBadge run={run} size={size} className={className} />;
  const engine = agentEngineId(agentEngine);
  return engine === "polpo" ? null : <EngineBadge engine={engine} size={size} className={className} />;
}

function Cell({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("min-w-0 space-y-1", className)}>
      <p className="text-label text-muted-foreground">{label}</p>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-small">{children}</div>
    </div>
  );
}

/** The run's engine profile, its gateway and how the cascade chose it (what each level set). */
export function RunEngineSelection({ run, className }: { run: Pick<TaskRunContext, "profile" | "gateway" | "selectionTrace" | "engineSnapshot" | "model">; className?: string }) {
  const rows = traceRows(run.selectionTrace);
  if (!run.profile && !run.gateway && !rows.length) return null;
  const snap = run.engineSnapshot;
  const kind = run.gateway?.kind ?? snap?.gatewayInfo?.kind;
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-caption", className)} data-testid="run-engine-selection">
      {run.profile && (
        <span className="inline-flex items-center gap-1">
          <span className="text-muted-foreground">Profile</span>
          <ProfileBadge id={run.profile} testId="run-profile" info={{
            ...(snap?.profileInfo?.label ? { label: snap.profileInfo.label } : {}),
            ...(snap?.harness ? { harness: snap.harness } : {}),
            ...(run.gateway ? { gateway: run.gateway.id, ...(run.gateway.label ? { gatewayLabel: run.gateway.label } : {}) } : {}),
            ...((snap?.model ?? run.model) ? { model: snap?.model ?? run.model } : {}),
          }} />
          {snap?.profileInfo?.version !== undefined && <span className="text-muted-foreground">v{snap.profileInfo.version}</span>}
        </span>
      )}
      {run.gateway && (
        <span className="inline-flex items-center gap-1" data-testid="run-gateway" title={`Gateway ${run.gateway.id}`}>
          <Server className="h-3 w-3 text-muted-foreground" />
          <span className="font-medium">{run.gateway.label ?? run.gateway.id}</span>
          {kind && <span className="text-muted-foreground">{GATEWAY_KIND_LABELS[kind as keyof typeof GATEWAY_KIND_LABELS] ?? kind}</span>}
        </span>
      )}
      {rows.length > 0 && (
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1" data-testid="run-selection-trace" title="How the engine was chosen: later levels win">
          {rows.map((r, i) => (
            <span key={`${r.level}-${i}`} className="inline-flex items-center gap-1" data-level={r.level}>
              {i > 0 && <ChevronRight className="h-3 w-3 text-muted-foreground" />}
              <span className="text-muted-foreground">{r.label}</span>
              <span>{r.choice}</span>
            </span>
          ))}
        </span>
      )}
    </div>
  );
}

/** An external worker's run: who did it, when it was claimed and last heard from, its tokens, the actual cost and the pay-as-you-go equivalent. */
function ExternalRunDetail({ run }: { run: TaskRunContext }) {
  const model = modelLabel(run.model);
  const d = run.cost?.tokenDetail;
  return (
    <div className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="run-context-detail" data-run={run.runId} data-engine="external">
      <Cell label="Engine">
        {model && <span className="font-medium" data-testid="run-model" title={run.model}>{model}</span>}
        {model && <span aria-hidden className="text-muted-foreground/70">·</span>}
        <span className="inline-flex min-w-0 font-medium" data-testid="run-engine"><EngineMark engine={runEngineInfo(run).engine} model={run.model} size={18} /></span>
      </Cell>
      <Cell label="Worker">
        <span className="font-medium" data-testid="run-worker">{run.worker ?? "—"}</span>
        <span className="text-caption text-muted-foreground" data-testid="run-claimed-at">claimed {new Date(run.startedAt).toLocaleString()}</span>
        {run.heartbeatAt && <span className="text-caption text-muted-foreground" data-testid="run-heartbeat">· heartbeat {new Date(run.heartbeatAt).toLocaleTimeString()}</span>}
        {run.note && <p className="w-full whitespace-pre-wrap break-words text-caption text-muted-foreground" data-testid="run-note">{run.note}</p>}
      </Cell>
      <Cell label="Tokens">
        {run.cost?.tokens !== undefined ? (
          <span className="text-caption text-muted-foreground" data-testid="run-tokens" title={d ? `input ${d.input} · output ${d.output} · cache read ${d.cacheRead} · cache write ${d.cacheWrite}` : undefined}>
            {formatTokens(run.cost.tokens) ?? "0"} tokens{run.cost.cachedTokens ? ` + ${formatTokens(run.cost.cachedTokens)} cached` : ""}
          </span>
        ) : <span className="text-muted-foreground">{run.status === "running" ? "Working…" : "—"}</span>}
      </Cell>
      <Cell label="Cost">
        <div className="w-full space-y-0.5" data-testid="run-cost">
          <div className="flex items-baseline gap-1.5">
            <span className="font-medium tabular-nums" data-testid="run-actual-cost">{formatUsd(run.cost?.harnessUsd) ?? "—"}</span>
            <span className="text-caption text-muted-foreground">actual</span>
          </div>
          {run.cost?.equivalentUsd !== undefined && (
            <p className="text-caption text-muted-foreground" data-testid="run-equivalent-cost" title="What the same work would cost at API prices (reported by the worker, else the model's list price)">
              ≈ {formatUsd(run.cost.equivalentUsd)} pay-as-you-go equivalent
            </p>
          )}
        </div>
      </Cell>
    </div>
  );
}

function RunDetail({ run, computer }: { run: TaskRunContext; computer?: Computer }) {
  if (run.engine === "external") return <ExternalRunDetail run={run} />;
  const isHarness = run.engine !== "polpo";
  const model = modelLabel(run.model);
  const usd = run.cost?.harnessUsd ?? run.cost?.modelUsd;
  const costLabel = run.cost?.harnessUsd !== undefined ? `${engineLabel(run.engine)} estimate` : run.cost?.modelUsd !== undefined ? "model cost" : undefined;
  const budgetPct = run.budgetUsd && usd !== undefined ? Math.min(100, (usd / run.budgetUsd) * 100) : undefined;
  const c = run.computer;
  const computerName = c.kind === "host" && c.id === "host" ? "This server" : c.kind === "ephemeral" ? "Ephemeral sandbox" : c.name ?? computer?.name ?? c.id;

  return (
    <div className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-5" data-testid="run-context-detail" data-run={run.runId}>
      <Cell label="Engine">
        {/* the model, then the engine that ran it (as recorded), then how it authenticated */}
        {model && <span className="font-medium" data-testid="run-model" title={run.model}>{model}</span>}
        {model && <span aria-hidden className="text-muted-foreground/70">·</span>}
        <span className="inline-flex min-w-0 font-medium" data-testid="run-engine">
          <EngineMark engine={runEngineInfo(run).engine} model={run.model} size={18} />
        </span>
        {run.agentVersion && (
          <Badge variant="outline" className="font-mono text-micro font-normal" title={`${run.agent ?? "The agent"} at version ${run.agentVersion}`} data-testid="run-agent-version">
            {run.agent ? `${run.agent}@` : "v"}{run.agentVersion}
          </Badge>
        )}
        {run.auth && (
          <span className="inline-flex items-center gap-1 text-muted-foreground" data-testid="run-auth"
            title={`${AUTH_LABELS[run.auth.kind] ?? run.auth.kind}${run.auth.provider && run.auth.kind === "api-key" ? ` · ${run.auth.provider}` : ""}${run.auth.region ? ` · ${run.auth.region}` : ""}`}>
            {openCodeProviderIcon(run.engine, run.auth)
              ? <ProviderIcon name={openCodeProviderIcon(run.engine, run.auth)!} size={14} />
              : <BrandIcon name={authBrand(run.auth.kind, run.engine, run.auth.provider)} size={14} />}
            <span>via {AUTH_LABELS[run.auth.kind] ?? run.auth.kind}</span>
            {run.auth.region && <span className="text-caption">{run.auth.region}</span>}
          </span>
        )}
        {isHarness && run.permissionMode && run.permissionMode !== "allow-all" && <Badge variant="outline" className="text-micro">{run.permissionMode}</Badge>}
      </Cell>

      <Cell label="Computer">
        <BrandIcon name={computerBrand(c)} size={16} />
        {c.kind === "host" || c.kind === "ephemeral" ? (
          <span className="font-medium" data-testid="run-computer">{computerName}</span>
        ) : (
          <Link to={`/computers/${encodeURIComponent(c.id)}`} className="inline-flex items-center gap-0.5 font-medium hover:underline" data-testid="run-computer">
            {computerName}<ArrowUpRight className="h-3 w-3 text-muted-foreground" />
          </Link>
        )}
        <Badge variant="outline" className="text-micro font-normal" data-testid="run-computer-kind">{computerKindLabel(c)}</Badge>
        {computer && <StatusBadge computer={computer} className="text-micro" />}
        {c.kind === "ephemeral" && c.state && (
          <Badge variant="outline" className={cn("text-micro font-normal", MACHINE_STATE_CLASS[c.state])} data-testid="run-machine-state"
            title={MACHINE_STATE_TITLE[c.state]}>
            {MACHINE_STATE_LABEL[c.state]}
          </Badge>
        )}
        {c.kind === "ephemeral" && c.runningMs !== undefined && (
          <span className="inline-flex items-center gap-0.5 text-caption text-muted-foreground" title="Compute time of the machine (what the provider bills)" data-testid="run-machine-time">
            <Timer className="h-3 w-3" />{formatMs(c.runningMs)}
          </span>
        )}
        {c.remoteId && <span className="truncate font-mono text-micro text-muted-foreground" title="The provider's machine id">{c.remoteId}</span>}
      </Cell>

      <Cell label="Egress">
        {run.egress.mode === "proxy" ? (
          <span className="inline-flex items-center gap-1" data-testid="run-egress">
            {run.egress.tailscale ? <BrandIcon name="tailscale" size={14} /> : <Globe className="h-3.5 w-3.5 text-muted-foreground" />}
            <span className="font-medium">{run.egress.proxy}</span>
            <span className="text-muted-foreground">{run.egress.tailscale ? "via Tailscale" : "proxy"}</span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-muted-foreground" data-testid="run-egress"><Globe className="h-3.5 w-3.5" /> Direct</span>
        )}
      </Cell>

      <Cell label="Session">
        {run.session ? (
          <span className="inline-flex items-center gap-1" data-testid="run-session">
            <Badge variant="outline" className={cn("text-micro font-normal", run.session.resumed ? "border-info/30 bg-info/10 text-info" : "")}>
              {run.session.resumed ? "Resumed" : "New"}
            </Badge>
            {run.session.bootstrapMs !== undefined && (
              <span className="inline-flex items-center gap-0.5 text-muted-foreground" title={run.session.resumed ? "Time to re-attach the session" : "Time to start the runtime (bootstrap included)"}>
                <Timer className="h-3 w-3" />{formatMs(run.session.bootstrapMs)}
              </span>
            )}
          </span>
        ) : (
          <span className="text-muted-foreground" data-testid="run-session">{isHarness ? (run.status === "running" ? "Starting…" : "—") : run.continuation ? "Continued" : "In process"}</span>
        )}
      </Cell>

      <Cell label="Cost">
        <div className="w-full space-y-1" data-testid="run-cost">
          <div className="flex items-baseline gap-1.5">
            <span className="font-medium tabular-nums">{formatUsd(usd) ?? "—"}</span>
            {run.budgetUsd ? <span className="text-caption text-muted-foreground">of {formatUsd(run.budgetUsd)} budget</span> : costLabel ? <span className="text-caption text-muted-foreground">{costLabel}</span> : null}
          </div>
          {budgetPct !== undefined && (
            <Progress value={budgetPct} className={cn("h-1.5", budgetPct >= 90 && "[&>[data-slot=progress-indicator]]:bg-destructive")} aria-label="Budget used" data-testid="run-budget" />
          )}
          {run.cost?.tokens ? (
            <p className="text-caption text-muted-foreground" data-testid="run-tokens">
              {(run.cost.tokens / 1000).toFixed(1)}k tokens
              {run.cost.cachedTokens ? ` + ${formatTokens(run.cost.cachedTokens)} cached` : ""}
            </p>
          ) : null}
        </div>
      </Cell>
    </div>
  );
}

/**
 * A task's total cost, every run (retries, continuations, directions), for headers, list rows and
 * board cards: "$1.24" ("+" when older runs were dropped), with the runs and tokens in its title.
 */
export function TaskCostBadge({ cost, size = "sm", className }: {
  cost: (TaskCostSummary & Partial<Pick<TaskCost, "unpricedRuns" | "recoveredUsd" | "lastRunUsd">>) | undefined;
  /** md: the task header (next to its status). */
  size?: "sm" | "md";
  className?: string;
}) {
  if (!cost || !hasRecordedCost(cost)) return null;
  const title = `Total cost of ${cost.runs} run${cost.runs === 1 ? "" : "s"}: ${formatUsd(cost.usd)}`
    + `${cost.runs > 1 && cost.lastRunUsd !== undefined ? ` (latest ${formatUsd(cost.lastRunUsd)})` : ""}`
    + `${formatTokens(cost.tokens) ? ` · ${formatTokens(cost.tokens)} tokens` : ""}`
    + `${cost.partial ? " · partial: older runs dropped" : ""}`;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center tabular-nums",
        size === "md" ? "gap-1 rounded-md border border-border/40 px-1.5 py-0.5 text-xs font-medium text-foreground" : "gap-0.5 text-micro text-muted-foreground",
        className,
      )}
      title={title}
      aria-label={title}
      data-testid="task-cost-badge"
    >
      <Coins className={size === "md" ? "h-3 w-3 text-muted-foreground" : "h-2.5 w-2.5"} />
      {formatUsd(cost.usd)}{cost.partial ? "+" : ""}
      {cost.runs > 1 && (size === "md"
        ? <span className="font-normal text-muted-foreground">· {cost.runs} runs</span>
        : <span className="text-muted-foreground/70">·{cost.runs}</span>)}
    </span>
  );
}

/** "Total, 3 runs: $1.62 · Latest: $1.50", with the cost by engine when more than one ran. */
export function TaskCostSummaryLine({ cost, className }: { cost: TaskCost; className?: string }) {
  if (!hasRecordedCost(cost)) return null;
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 text-small", className)} data-testid="task-cost-total">
      <span className="inline-flex items-center gap-1">
        <Coins className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="text-muted-foreground">Total{cost.runs > 1 ? `, ${cost.runs} runs` : ""}:</span>
        <span className="font-semibold tabular-nums" data-testid="task-cost-total-usd">{formatUsd(cost.usd)}{cost.partial ? "+" : ""}</span>
      </span>
      {cost.runs > 1 && cost.lastRunUsd !== undefined && (
        <span className="text-caption text-muted-foreground" data-testid="task-cost-latest">Latest: <span className="tabular-nums">{formatUsd(cost.lastRunUsd)}</span></span>
      )}
      {formatTokens(cost.tokens) && <span className="text-caption text-muted-foreground">{formatTokens(cost.tokens)} tokens</span>}
      {cost.equivalentUsd !== undefined && (
        <span className="text-caption text-muted-foreground" data-testid="task-cost-equivalent" title="External workers' runs: what the same work would cost at API prices; the total above is the actual cost">
          ≈ <span className="tabular-nums">{formatUsd(cost.equivalentUsd)}</span> pay-as-you-go equivalent
        </span>
      )}
      {cost.byEngine.length > 1 && (
        <span className="inline-flex flex-wrap items-center gap-2 text-caption text-muted-foreground" data-testid="task-cost-engines">
          {cost.byEngine.map((e) => (
            <span key={e.engine} className="inline-flex items-center gap-1" title={`${engineLabel(e.engine)}: ${e.runs} run${e.runs === 1 ? "" : "s"}`}>
              <BrandIcon name={engineBrand(e.engine)} size={12} />
              <span className="tabular-nums">{formatUsd(e.usd)}</span>
            </span>
          ))}
        </span>
      )}
      {cost.partial && <span className="text-caption text-warning" title="A task keeps its latest 20 runs: the older ones are not counted">older runs not counted</span>}
      {cost.recoveredUsd ? <span className="text-caption text-muted-foreground" title="Runs dropped past the latest 20: their harness cost comes from the usage records">incl. {formatUsd(cost.recoveredUsd)} from earlier runs</span> : null}
    </div>
  );
}

const shortTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

/** The task detail page's Run card: what every run cost in all, the latest run (or the one picked) and the runs before it. */
export function RunContextCard({ runs, cost: given, computers, className }: { runs: TaskRunContext[] | undefined; cost?: TaskCost; computers?: Computer[]; className?: string }) {
  const [picked, setPicked] = useState<string | null>(null);
  if (!runs?.length) return null;
  const current = runs.find((r) => r.runId === picked) ?? runs[runs.length - 1]!;
  const index = runs.indexOf(current);
  const computer = computers?.find((c) => c.id === current.computer.id);
  const cost = given ?? taskCostOf({ runs })!;
  const runUsdOf = new Map(cost.perRun.map((r) => [r.runId, r.usd]));

  return (
    <Card className={cn("gap-0 py-0", className)} data-testid="run-context-card">
      <CardContent className="space-y-3 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-label text-muted-foreground">Run {runs.length > 1 ? `${index + 1} of ${runs.length}` : ""}</span>
          <Badge variant="outline" className={cn("text-micro font-normal capitalize", STATUS_TONE[current.status])}>{current.status}</Badge>
          {current.continuation && <Badge variant="outline" className="text-micro font-normal">continuation</Badge>}
          <span className="text-caption text-muted-foreground">
            {new Date(current.startedAt).toLocaleString()}
            {current.durationMs !== undefined ? ` · ${formatMs(current.durationMs)}` : ""}
            {current.exitCode !== undefined && current.exitCode !== 0 ? ` · exit ${current.exitCode}` : ""}
          </span>
        </div>
        <TaskCostSummaryLine cost={cost} className="border-b pb-2" />
        <RunDetail run={current} computer={computer} />
        <RunEngineSelection run={current} className="border-t pt-2" />
        {runs.length > 1 && (
          <div className="space-y-1 border-t pt-2" data-testid="run-history">
            <p className="flex items-center gap-1 text-label text-muted-foreground"><History className="h-3 w-3" /> Runs</p>
            <ol className="space-y-0.5">
              {runs.map((r, i) => (
                <li key={r.runId}>
                  <button
                    type="button"
                    onClick={() => setPicked(r.runId)}
                    className={cn(
                      "flex w-full min-w-0 items-center gap-2 rounded-control px-2 py-1 text-left text-caption hover:bg-accent/30",
                      r === current && "bg-accent/40",
                    )}
                    aria-pressed={r === current}
                    data-testid={`run-history-${r.runId}`}
                  >
                    <span className="w-5 shrink-0 tabular-nums text-muted-foreground">{i + 1}</span>
                    <span className="hidden w-28 shrink-0 tabular-nums text-muted-foreground sm:inline" data-testid="run-history-time">{shortTime(r.startedAt)}</span>
                    <RunModelWithEngine run={r} pretty compact size={12} className="min-w-0" testId="run-history-model" />
                    {r.agentVersion && <span className="shrink-0 font-mono text-muted-foreground" data-testid="run-history-agent-version">v{r.agentVersion}</span>}
                    <BrandIcon name={computerBrand(r.computer)} size={12} />
                    <span className="truncate text-muted-foreground">{r.computer.name ?? r.computer.id}</span>
                    {r.continuation && <span className="text-muted-foreground">continuation</span>}
                    <span className="ml-auto flex shrink-0 items-center gap-2">
                      {r.durationMs !== undefined && <span className="hidden tabular-nums text-muted-foreground sm:inline" data-testid="run-history-duration">{formatMs(r.durationMs)}</span>}
                      <span className={cn("capitalize", r.status === "failed" ? "text-destructive" : r.status === "completed" ? "text-success" : "text-muted-foreground")}>{r.status}</span>
                      <span className="w-14 text-right tabular-nums text-foreground" data-testid="run-history-cost">{formatUsd(runUsdOf.get(r.runId)) ?? "—"}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
